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

function buildAnswerRecord(qtype: number, ip: string): Buffer {
  // RFC 1035 §4.1.4 compression pointer (0xC00C) points to QNAME at byte 12,
  // keeping responses well under the 512-byte classic UDP DNS limit.
  const namePtr = Buffer.from([0xC0, 0x0C])
  const answer = Buffer.alloc(10)
  answer.writeUInt16BE(qtype, 0)
  answer.writeUInt16BE(1, 2) // IN
  // Short TTL (10s) so stopping a dev server clears promptly from OS caches.
  answer.writeUInt32BE(10, 4)

  if (qtype === 1) {
    answer.writeUInt16BE(4, 8)
    const ipParts = ip.split('.').map(p => Number.parseInt(p, 10))
    return Buffer.concat([namePtr, answer, Buffer.from(ipParts)])
  }
  answer.writeUInt16BE(16, 8)
  return Buffer.concat([namePtr, answer, Buffer.from([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1])])
}

function buildResponse(queryId: number, queryFlags: number, question: DnsQuestion, ip: string): Buffer {
  // Only IN (1) and ANY (255) classes are served; other classes (CH/HS) get REFUSED (5).
  if (question.class !== 1 && question.class !== 255)
    return buildEmptyResponse(queryId, queryFlags, question, 5)

  const recordTypes = question.type === 255
    ? [1, 28] // ANY -> return both A and AAAA
    : (question.type === 1 || question.type === 28)
        ? [question.type]
        : []

  if (recordTypes.length === 0) {
    // Domain exists but has no records of this type (e.g. HTTPS/65, TXT, MX):
    // RFC 1035/4074 require NOERROR + ANCOUNT=0 (NODATA), NOT NXDOMAIN.
    return buildEmptyResponse(queryId, queryFlags, question, 0)
  }

  const parts: Buffer[] = []
  const header = Buffer.alloc(12)
  header.writeUInt16BE(queryId, 0)
  header.writeUInt16BE(responseFlags(queryFlags, 0), 2)
  header.writeUInt16BE(1, 4)
  header.writeUInt16BE(recordTypes.length, 6)
  header.writeUInt16BE(0, 8)
  header.writeUInt16BE(0, 10)
  parts.push(header)

  const encodedName = encodeName(question.name)
  parts.push(encodedName)
  const qtype = Buffer.alloc(4)
  qtype.writeUInt16BE(question.type, 0)
  qtype.writeUInt16BE(question.class, 2)
  parts.push(qtype)

  for (const rt of recordTypes)
    parts.push(buildAnswerRecord(rt, ip))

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
  // RFC 1035: non-QUERY opcodes (bits 11-14) return NOTIMP (RCODE 4).
  const opcode = (header.flags >> 11) & 0x0F
  if (opcode !== 0)
    return buildEmptyResponse(header.id, header.flags, question, 4)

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

let dnsStartPromise: Promise<boolean> | null = null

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

  if (dnsStartPromise) {
    const ok = await dnsStartPromise
    if (ok && dnsServer) {
      if (replace)
        configuredDomains = new Set(devDomains)
      else
        devDomains.forEach(d => configuredDomains.add(d))
    }
    return ok
  }

  configuredDomains = new Set(devDomains)

  dnsStartPromise = new Promise<boolean>((resolve) => {
    const server = dgram.createSocket('udp4')
    let bound = false

    const onBindError = (err: Error): void => {
      debugLog('dns', `DNS server bind error: ${err.message}`, verbose)
      try { server.close() }
      catch {}
      resolve(false)
    }

    server.once('error', onBindError)

    server.on('message', (msg, rinfo) => {
      try {
        const response = buildDnsReplyForPacket(msg, configuredDomains)
        if (!response)
          return
        server.send(response, rinfo.port, rinfo.address, (sendErr) => {
          if (sendErr)
            debugLog('dns', `DNS send error to ${rinfo.address}:${rinfo.port}: ${sendErr.message}`, verbose)
        })
      }
      catch (err) {
        debugLog('dns', `Error processing DNS query: ${err}`, verbose)
      }
    })

    server.once('listening', () => {
      bound = true
      server.off('error', onBindError)
      // Once listening, log transient UDP errors without tearing down the server.
      server.on('error', (err) => {
        debugLog('dns', `Transient DNS socket error (continuing): ${err.message}`, verbose)
      })
      dnsServer = server
      const address = server.address()
      debugLog('dns', `DNS server listening on ${address.address}:${address.port}`, verbose)
      resolve(true)
    })

    try {
      server.bind(DNS_PORT, '127.0.0.1')
    }
    catch (err) {
      if (!bound) {
        debugLog('dns', `Failed to bind DNS server: ${err}`, verbose)
        try { server.close() }
        catch {}
        resolve(false)
      }
    }
  }).finally(() => {
    dnsStartPromise = null
  })

  return dnsStartPromise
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

async function writeResolverFile(basename: string, verbose?: boolean): Promise<boolean> {
  assertSafeBasename(basename)
  const targetPath = resolverFilePath(basename)
  // Never overwrite a non-rpx user/VPN/Valet resolver file.
  const existing = await readResolverFile(basename).catch(() => null)
  if (existing !== null && !contentLooksLikeRpxResolver(existing)) {
    debugLog('dns', `Refusing to overwrite non-rpx resolver file ${targetPath}`, verbose)
    return false
  }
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
  return true
}

async function removeResolverFile(basename: string, verbose?: boolean): Promise<boolean> {
  assertSafeBasename(basename)
  const targetPath = resolverFilePath(basename)
  const existing = await readResolverFile(basename).catch(() => null)
  if (existing === null)
    return true // already gone
  if (!contentLooksLikeRpxResolver(existing)) {
    debugLog('dns', `Refusing to remove non-rpx resolver file ${targetPath}`, verbose)
    return false
  }
  const { execSudoFileSync, isProcessElevated } = await import('./utils')
  if (isProcessElevated()) {
    await fsp.rm(targetPath, { force: true })
  }
  else {
    execSudoFileSync('rm', ['-f', '--', targetPath])
  }
  debugLog('dns', `Removed ${targetPath}`, verbose)
  return true
}

/**
 * @deprecated Use {@link setupDevelopmentDns}. Domain-scoped resolver files only.
 */
export async function setupResolver(verbose?: boolean, domains?: string[]): Promise<boolean> {
  return setupDevelopmentDns({ domains: domains ?? [], verbose })
}

async function installResolvers(basenames: string[], verbose?: boolean): Promise<string[] | null> {
  if (process.platform !== 'darwin')
    return basenames

  const { authorizeSystemAccess } = await import('./utils')
  if (!authorizeSystemAccess({ interactive: false })) {
    debugLog('dns', 'No elevated or cached sudo credentials, cannot create resolver files', verbose)
    return null
  }

  try {
    const written: string[] = []
    for (const basename of basenames) {
      if (await writeResolverFile(basename, verbose))
        written.push(basename)
    }
    if (written.length > 0)
      await flushDnsCache(verbose)
    return written
  }
  catch (err) {
    debugLog('dns', `Failed to create resolver file: ${err}`, verbose)
    return null
  }
}

async function uninstallResolvers(basenames: string[], verbose?: boolean): Promise<{ removed: string[], remaining: string[] }> {
  if (process.platform !== 'darwin' || basenames.length === 0)
    return { removed: [], remaining: [] }

  const { authorizeSystemAccess } = await import('./utils')
  if (!authorizeSystemAccess({ interactive: false }))
    return { removed: [], remaining: [...basenames] }

  const removed: string[] = []
  const remaining: string[] = []
  for (const basename of basenames) {
    try {
      if (await removeResolverFile(basename, verbose))
        removed.push(basename)
      else
        remaining.push(basename)
    }
    catch (err) {
      debugLog('dns', `Failed to remove resolver file ${basename}: ${err}`, verbose)
      remaining.push(basename)
    }
  }
  if (removed.length > 0)
    await flushDnsCache(verbose)
  return { removed, remaining }
}

/** Remove legacy whole-TLD resolver files (e.g. `/etc/resolver/com`). */
export async function removeLegacyTldResolvers(verbose?: boolean): Promise<string[]> {
  if (process.platform !== 'darwin')
    return []

  const candidates: string[] = []
  for (const label of LEGACY_TLD_RESOLVER_LABELS) {
    const content = await readResolverFile(label).catch(() => null)
    if (content && contentLooksLikeRpxResolver(content))
      candidates.push(label)
  }
  if (candidates.length === 0)
    return []
  const { removed } = await uninstallResolvers(candidates, verbose)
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
  let attachedToExisting = false
  let started = await startDnsServer(domains, opts.verbose, opts.replace)
  if (!started) {
    const probeHost = domains[0]
    if (probeHost && await isRpxDevelopmentDnsAnswering(probeHost)) {
      started = true
      attachedToExisting = true
    }
    else {
      debugLog('dns', 'Dev DNS server not available on 127.0.0.1:15353', opts.verbose)
    }
  }

  if (!started)
    return false

  const installed = await installResolvers(basenames, opts.verbose)
  if (!installed)
    return false

  // When attaching to a DNS server already owned by another live process (e.g.
  // the daemon), preserve its ownerPid and merge domains/resolvers so our exit
  // doesn't trigger stale-DNS teardown under the running daemon.
  const existingState = attachedToExisting ? await loadDnsState(rpxDir) : null
  const keepExistingOwner = Boolean(
    existingState?.ownerPid
    && existingState.ownerPid !== process.pid
    && isPidAlive(existingState.ownerPid),
  )
  const mergedResolvers = keepExistingOwner
    ? [...new Set([...(existingState?.resolvers ?? []), ...installed])].sort()
    : installed
  const mergedDomains = keepExistingOwner
    ? [...new Set([...(existingState?.domains ?? []), ...domains])].sort()
    : domains

  const state: DnsState = {
    version: DNS_STATE_VERSION,
    resolvers: mergedResolvers,
    domains: mergedDomains,
    ownerPid: keepExistingOwner ? existingState!.ownerPid : (opts.ownerPid ?? process.pid),
    updatedAt: new Date().toISOString(),
  }
  await saveDnsState(rpxDir, state)
  return true
}

let dnsSyncInFlight = false
let dnsSyncPending: { entries: RegistryEntry[], opts: { rpxDir?: string, verbose?: boolean, ownerPid?: number } } | null = null

/**
 * Sync resolver + DNS state to the current set of registry hosts (daemon mode).
 * Serialized latest-wins so rapid registry updates never interleave out of order.
 */
export async function syncDevelopmentDnsFromRegistry(
  entries: RegistryEntry[],
  opts: { rpxDir?: string, verbose?: boolean, ownerPid?: number } = {},
): Promise<void> {
  dnsSyncPending = { entries, opts }
  if (dnsSyncInFlight)
    return
  dnsSyncInFlight = true
  try {
    while (dnsSyncPending) {
      const batch = dnsSyncPending
      dnsSyncPending = null
      const domains = batch.entries.map(e => e.to).filter(Boolean)
      const rpxDir = batch.opts.rpxDir ?? getDaemonRpxDir()
      const wanted = resolverBasenamesForDomains(domains)
      const state = await loadDnsState(rpxDir)
      const previous = state?.resolvers ?? []
      const toRemove = previous.filter(b => !wanted.includes(b))

      let unremoved: string[] = []
      if (toRemove.length > 0) {
        const res = await uninstallResolvers(toRemove, batch.opts.verbose)
        unremoved = res.remaining
      }

      if (wanted.length === 0) {
        stopDnsServer(batch.opts.verbose)
        if (unremoved.length === 0) {
          await clearDnsState(rpxDir)
        }
        else {
          await saveDnsState(rpxDir, {
            version: DNS_STATE_VERSION,
            resolvers: unremoved,
            domains: [],
            ownerPid: batch.opts.ownerPid ?? process.pid,
            updatedAt: new Date().toISOString(),
          })
        }
        continue
      }

      await setupDevelopmentDns({
        domains,
        rpxDir,
        verbose: batch.opts.verbose,
        ownerPid: batch.opts.ownerPid ?? process.pid,
        replace: true,
      })
    }
  }
  finally {
    dnsSyncInFlight = false
  }
}

/**
 * Stop DNS and remove all resolver files recorded in state (plus legacy TLD files).
 * Only clears `dns-state.json` when all tracked resolvers were actually removed.
 */
export async function tearDownDevelopmentDns(opts: { rpxDir?: string, verbose?: boolean } = {}): Promise<void> {
  const rpxDir = opts.rpxDir ?? getDaemonRpxDir()
  stopDnsServer(opts.verbose)

  const state = await loadDnsState(rpxDir)
  const fromState = state?.resolvers ?? []
  const { remaining } = await uninstallResolvers(fromState, opts.verbose)
  await removeLegacyTldResolvers(opts.verbose)
  if (remaining.length === 0) {
    await clearDnsState(rpxDir)
  }
  else {
    await saveDnsState(rpxDir, {
      version: DNS_STATE_VERSION,
      resolvers: remaining,
      domains: state?.domains ?? [],
      ownerPid: null,
      updatedAt: new Date().toISOString(),
    })
  }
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
