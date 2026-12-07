import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import * as process from 'node:process'
import { isPidAlive } from './registry'
import { debugLog, execSudoFileSync, isProcessElevated } from './utils'

/** Strict RFC 1123 hostname validation to prevent newline/comment injection into /etc/hosts. */
const VALID_HOSTS_NAME_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/i

export function isValidHostsHostname(host: string): boolean {
  const trimmed = host.trim()
  return trimmed.length > 0 && trimmed.length <= 253 && VALID_HOSTS_NAME_RE.test(trimmed)
}

/** `.localhost` names resolve to loopback per RFC 6761 — no /etc/hosts entry needed. */
export function isLoopbackDevelopmentHost(host: string): boolean {
  const normalized = host.trim().toLowerCase()
  return normalized === 'localhost'
    || normalized.endsWith('.localhost')
    || normalized.endsWith('.localhost.')
}

export const hostsFilePath: string = process.platform === 'win32'
  ? path.join(process.env.windir || 'C:\\Windows', 'System32', 'drivers', 'etc', 'hosts')
  : '/etc/hosts'

/**
 * Inline marker identifying an /etc/hosts line rpx owns. New entries are
 * stamped with the owning process id so a garbage-collection pass (the
 * daemon's periodic sweep, or `removeStaleRpxHosts`) can reap lines whose
 * owner died without cleaning up:
 *
 *   127.0.0.1 example.test # rpx:pid=12345
 *
 * Older entries used a `# Added by rpx` comment above each address pair;
 * removal still understands that legacy layout.
 */
export const RPX_HOSTS_MARKER = '# rpx'
const LEGACY_HOSTS_MARKER = '# Added by rpx'
const LOOPBACK_ADDRESSES = new Set(['127.0.0.1', '::1'])

/** Serialize read-modify-write operations in-process to prevent lost updates between add/remove/GC. */
let hostsWriteChain: Promise<void> = Promise.resolve()

function withHostsLock<T>(fn: () => Promise<T>): Promise<T> {
  const run = hostsWriteChain.then(fn, fn)
  hostsWriteChain = run.then(() => undefined, () => undefined)
  return run
}

export interface HostsLine {
  address: string
  names: string[]
  comment: string
  /** PID parsed from an inline `# rpx:pid=N` marker, if present. */
  rpxPid: number | null
  /** True when the line carries the inline rpx marker. */
  rpxManaged: boolean
}

/**
 * Parse one /etc/hosts line into address, hostnames, and rpx ownership.
 * Returns null for blank lines and pure comments. Host matching anywhere in
 * this module is exact token comparison — never substring — so removing
 * `example.test` can never touch `api.example.test`.
 */
export function parseHostsLine(line: string): HostsLine | null {
  const hashIndex = line.indexOf('#')
  const body = (hashIndex === -1 ? line : line.slice(0, hashIndex)).trim()
  if (!body)
    return null

  const comment = hashIndex === -1 ? '' : line.slice(hashIndex + 1).trim()
  const [address, ...names] = body.split(/\s+/)
  if (!address || names.length === 0)
    return null

  const marker = /^rpx(?::pid=(\d+))?$/.exec(comment)
  return {
    address,
    names,
    comment,
    rpxPid: marker?.[1] ? Number.parseInt(marker[1], 10) : null,
    rpxManaged: marker !== null,
  }
}

/** True when the line maps `host` exactly (case-insensitively) to loopback. */
export function hostsLineMapsHost(line: string, host: string): boolean {
  const parsed = parseHostsLine(line)
  if (!parsed || !LOOPBACK_ADDRESSES.has(parsed.address))
    return false
  const target = host.trim().toLowerCase()
  return parsed.names.some(n => n.toLowerCase() === target)
}

export interface HostsFilterResult {
  content: string
  removed: string[]
}

/**
 * Remove rpx-owned loopback lines for `hostsToRemove` from hosts-file content.
 *
 * Ownership rules:
 *   - Inline-marked lines (`# rpx:pid=N` / `# rpx`) strip matching hostnames
 *     and are dropped once no hostnames remain on that line.
 *   - Legacy `# Added by rpx` blocks own the address lines directly beneath
 *     them; matched lines are dropped and the comment is dropped only when
 *     its whole block went away (previously every legacy comment in the file
 *     was stripped even when its hosts stayed — orphaning unmarked lines).
 *   - Unmarked lines are never touched: a hand-written entry belongs to the
 *     user, and a missing marker must not become a deletion license.
 */
export function filterRpxHostsEntries(content: string, hostsToRemove: string[]): HostsFilterResult {
  const removal = new Set(hostsToRemove.map(h => h.trim().toLowerCase()).filter(Boolean))
  const removed = new Set<string>()
  const lines = content.split('\n')
  const out: string[] = []

  let i = 0
  while (i < lines.length) {
    const line = lines[i] as string

    if (line.trim() === LEGACY_HOSTS_MARKER) {
      const block: string[] = []
      let j = i + 1
      while (j < lines.length) {
        const blockLine = lines[j] as string
        if (blockLine.trim() === '' || blockLine.trim().startsWith('#'))
          break
        block.push(blockLine)
        j++
      }
      const kept: string[] = []
      for (const blockLine of block) {
        const parsed = parseHostsLine(blockLine)
        const hit = parsed !== null
          && LOOPBACK_ADDRESSES.has(parsed.address)
          && parsed.names.some(n => removal.has(n.toLowerCase()))
        if (!hit) {
          kept.push(blockLine)
          continue
        }
        const remaining: string[] = []
        for (const name of (parsed as HostsLine).names) {
          if (removal.has(name.toLowerCase()))
            removed.add(name)
          else
            remaining.push(name)
        }
        if (remaining.length > 0)
          kept.push(`${(parsed as HostsLine).address} ${remaining.join(' ')}`)
      }
      // The comment survives only while it still owns at least one line.
      if (kept.length > 0 || block.length === 0)
        out.push(line, ...kept)
      i = j
      continue
    }

    const parsed = parseHostsLine(line)
    if (parsed?.rpxManaged && LOOPBACK_ADDRESSES.has(parsed.address) && parsed.names.some(n => removal.has(n.toLowerCase()))) {
      const remaining: string[] = []
      for (const name of parsed.names) {
        if (removal.has(name.toLowerCase()))
          removed.add(name)
        else
          remaining.push(name)
      }
      if (remaining.length > 0)
        out.push(`${parsed.address} ${remaining.join(' ')} # ${parsed.comment}`)
      i++
      continue
    }

    out.push(line)
    i++
  }

  while (out.length > 0 && (out[out.length - 1] as string).trim() === '')
    out.pop()

  return { content: `${out.join('\n')}\n`, removed: [...removed] }
}

export interface StaleRpxHostsResult {
  content: string
  removed: string[]
  stalePids: number[]
}

/**
 * Drop inline-marked lines whose owning PID is dead. Lines without a PID
 * stamp (legacy blocks, hand-written entries) are kept: without an owner to
 * probe there is no safe automatic removal signal.
 */
export function dropStaleRpxHostsLines(content: string, isAlive: (pid: number) => boolean): StaleRpxHostsResult {
  const removed: string[] = []
  const stalePids = new Set<number>()
  const out: string[] = []

  for (const line of content.split('\n')) {
    const parsed = parseHostsLine(line)
    if (
      parsed?.rpxManaged
      && parsed.rpxPid !== null
      && LOOPBACK_ADDRESSES.has(parsed.address)
      && !isAlive(parsed.rpxPid)
    ) {
      removed.push(...parsed.names)
      stalePids.add(parsed.rpxPid)
      continue
    }
    out.push(line)
  }

  while (out.length > 0 && (out[out.length - 1] as string).trim() === '')
    out.pop()

  return { content: `${out.join('\n')}\n`, removed, stalePids: [...stalePids] }
}

/** Read the hosts file, escalating to sudo only when the plain read fails. */
async function readHostsFile(verbose?: boolean): Promise<string> {
  try {
    return await fs.promises.readFile(hostsFilePath, 'utf-8')
  }
  catch (err) {
    if (process.platform === 'win32')
      throw err
    debugLog('hosts', 'Reading hosts file requires elevated permissions, using sudo', verbose)
    return execSudoFileSync('cat', [hostsFilePath])
  }
}

/**
 * Write hosts-file content directly when permitted (root / Windows admin), or
 * via stdin-piped sudo without creating predictable `/tmp` files.
 */
async function writeHostsFile(content: string, verbose?: boolean): Promise<void> {
  // Always attempt direct write first when elevated or on Windows (where Administrator
  // tokens have direct write access without Unix `sudo`).
  if (isProcessElevated() || process.platform === 'win32') {
    const tmpPath = `${hostsFilePath}.rpx.${process.pid}.${randomUUID().slice(0, 8)}.tmp`
    try {
      await fs.promises.writeFile(tmpPath, content, { encoding: 'utf8', mode: 0o644 })
      await fs.promises.rename(tmpPath, hostsFilePath)
      return
    }
    catch (err) {
      await fs.promises.unlink(tmpPath).catch(() => {})
      const code = (err as NodeJS.ErrnoException).code
      if (code === 'EXDEV' || code === 'EBUSY' || code === 'EPERM' || process.platform === 'win32') {
        await fs.promises.writeFile(hostsFilePath, content, 'utf8')
        return
      }
      throw err
    }
  }

  // Non-elevated POSIX: pipe the new hosts content straight over stdin to `tee`
  // under sudo — no `/tmp` file, no shell interpolation, no password in argv.
  debugLog('hosts', `Writing ${hostsFilePath} via sudo tee`, verbose)
  execSudoFileSync('tee', [hostsFilePath], content)
}

export async function addHosts(hosts: string[], verbose?: boolean): Promise<void> {
  const validHosts: string[] = []
  const seen = new Set<string>()
  for (const raw of hosts) {
    const normalized = raw.trim().toLowerCase()
    if (!normalized || seen.has(normalized))
      continue
    if (!isValidHostsHostname(normalized)) {
      debugLog('hosts', `Refusing unsafe hostname for /etc/hosts: ${JSON.stringify(raw)}`, verbose)
      continue
    }
    seen.add(normalized)
    validHosts.push(normalized)
  }

  const needsHostsFile = validHosts.filter(h => !isLoopbackDevelopmentHost(h))
  const skipped = validHosts.filter(h => isLoopbackDevelopmentHost(h))
  if (skipped.length > 0) {
    debugLog('hosts', `Skipping /etc/hosts for loopback dev names: ${skipped.join(', ')}`, verbose)
  }
  if (needsHostsFile.length === 0)
    return

  debugLog('hosts', `Adding hosts: ${needsHostsFile.join(', ')}`, verbose)
  debugLog('hosts', `Using hosts file at: ${hostsFilePath}`, verbose)

  await withHostsLock(async () => {
    try {
      let existingContent: string
      try {
        existingContent = await readHostsFile(verbose)
      }
      catch (sudoErr) {
        console.log('  Could not read hosts file — skipping hosts setup')
        debugLog('hosts', `sudo read also failed: ${sudoErr}`, verbose)
        throw new Error(`Cannot read hosts file: ${sudoErr}`)
      }

      // Exact per-host check: a line for `api.example.test` must not count as
      // covering `example.test` (and `example.test.evil` must not either).
      const existingLines = existingContent.split('\n')
      const newEntries = needsHostsFile.filter(host =>
        !existingLines.some(line => hostsLineMapsHost(line, host)),
      )

      if (newEntries.length === 0) {
        debugLog('hosts', 'All hosts already exist in hosts file', verbose)
        return
      }

      // Each line is stamped with this process's PID so the daemon's sweep (or
      // `removeStaleRpxHosts`) can reap it if this session dies without cleanup.
      const pid = process.pid
      const prefix = existingContent.length === 0 || existingContent.endsWith('\n') ? '' : '\n'
      const hostEntries = newEntries.map(host =>
        `127.0.0.1 ${host} ${RPX_HOSTS_MARKER}:pid=${pid}\n::1 ${host} ${RPX_HOSTS_MARKER}:pid=${pid}`,
      ).join('\n')

      try {
        await writeHostsFile(`${existingContent}${prefix}${hostEntries}\n`, verbose)
        console.log(`  Hosts updated: ${newEntries.join(', ')}`)
      }
      // eslint-disable-next-line unused-imports/no-unused-vars
      catch (error) {
        // Don't throw — just tell the user what to add manually
        console.log('  Could not update hosts file automatically')
        console.log('  Add these entries to /etc/hosts:')
        newEntries.forEach((host) => {
          console.log(`    127.0.0.1 ${host}`)
          console.log(`    ::1 ${host}`)
        })
        console.log(`  Or run: sudo nano ${hostsFilePath}`)
      }
    }
    catch (err) {
      const error = err as Error
      debugLog('hosts', `Failed to manage hosts file: ${error.message}`, verbose)
      // Don't throw - hosts file management is best-effort
    }
  })
}

export async function removeHosts(hosts: string[], verbose?: boolean): Promise<void> {
  debugLog('hosts', `Removing hosts: ${hosts.join(', ')}`, verbose)

  await withHostsLock(async () => {
    try {
      let content: string
      try {
        content = await readHostsFile(verbose)
      }
      catch (sudoErr) {
        debugLog('hosts', `sudo read also failed: ${sudoErr}`, verbose)
        throw new Error(`Cannot read hosts file: ${sudoErr}`)
      }

      const { content: newContent, removed } = filterRpxHostsEntries(content, hosts)

      if (removed.length === 0) {
        debugLog('hosts', 'No matching rpx-managed hosts found to remove', verbose)
        return
      }

      try {
        await writeHostsFile(newContent, verbose)
        debugLog('hosts', `Hosts removed successfully: ${removed.join(', ')}`, verbose)
      }
      // eslint-disable-next-line unused-imports/no-unused-vars
      catch (error) {
        debugLog('hosts', 'Could not clean up hosts file automatically', verbose)
      }
    }
    catch (err) {
      debugLog('hosts', `Failed to clean up hosts file: ${(err as Error).message}`, verbose)
      // Don't throw - hosts file cleanup is best-effort
    }
  })
}

export async function checkHosts(hosts: string[], verbose?: boolean): Promise<boolean[]> {
  debugLog('hosts', `Checking hosts: ${hosts}`, verbose)

  let content: string
  try {
    content = await readHostsFile(verbose)
  }
  catch (readErr) {
    debugLog('hosts', `Cannot read hosts file, assuming entries don't exist: ${readErr}`, verbose)
    return hosts.map(() => false)
  }

  const lines = content.split('\n')
  return hosts.map(host => lines.some(line => hostsLineMapsHost(line, host)))
}

/**
 * Hostnames on inline-marked rpx lines whose owning PID is dead. Read-only:
 * safe for unprivileged diagnostics (e.g. `buddy doctor`) since /etc/hosts is
 * world-readable. Returns [] when the file cannot be read.
 */
export async function findStaleRpxHosts(isAlive: (pid: number) => boolean = isPidAlive): Promise<string[]> {
  let content: string
  try {
    content = await fs.promises.readFile(hostsFilePath, 'utf-8')
  }
  catch {
    return []
  }

  const stale: string[] = []
  for (const line of content.split('\n')) {
    const parsed = parseHostsLine(line)
    if (
      parsed?.rpxManaged
      && parsed.rpxPid !== null
      && LOOPBACK_ADDRESSES.has(parsed.address)
      && !isAlive(parsed.rpxPid)
    ) {
      stale.push(...parsed.names)
    }
  }
  return [...new Set(stale)]
}

/**
 * Remove inline-marked rpx hosts lines whose owning PID is dead. Runs inside
 * the (root) daemon's periodic GC so entries orphaned by a killed dev session
 * disappear within seconds instead of hijacking the domain forever. Returns
 * the removed hostnames; [] when nothing was stale or the write failed.
 */
export async function removeStaleRpxHosts(opts: { verbose?: boolean, isAlive?: (pid: number) => boolean } = {}): Promise<string[]> {
  const isAlive = opts.isAlive ?? isPidAlive

  return withHostsLock(async () => {
    let content: string
    try {
      content = await readHostsFile(opts.verbose)
    }
    catch (err) {
      debugLog('hosts', `stale hosts GC: cannot read hosts file: ${err}`, opts.verbose)
      return []
    }

    const { content: newContent, removed, stalePids } = dropStaleRpxHostsLines(content, isAlive)
    if (removed.length === 0)
      return []

    try {
      await writeHostsFile(newContent, opts.verbose)
      debugLog('hosts', `stale hosts GC: removed ${removed.join(', ')} (dead pid(s): ${stalePids.join(', ')})`, opts.verbose)
      return [...new Set(removed)]
    }
    catch (err) {
      debugLog('hosts', `stale hosts GC: write failed: ${err}`, opts.verbose)
      return []
    }
  })
}
