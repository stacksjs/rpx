import type { RegistryEntry } from '../src/registry'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import * as fsp from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import * as process from 'node:process'
import {
  gcStaleEntries,
  isPidAlive,
  isValidId,
  readAll,
  readEntry,
  removeEntry,
  watchRegistry,
  writeEntry,
} from '../src/registry'

let tmpDir: string

function entry(id: string, overrides: Partial<RegistryEntry> = {}): RegistryEntry {
  return {
    id,
    from: 'localhost:5173',
    to: `${id}.localhost`,
    pid: process.pid,
    cwd: process.cwd(),
    createdAt: new Date().toISOString(),
    ...overrides,
  }
}

beforeEach(async () => {
  tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'rpx-registry-test-'))
})

afterEach(async () => {
  await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {})
})

describe('isValidId', () => {
  it('accepts plain ids', () => {
    expect(isValidId('pet-store')).toBe(true)
    expect(isValidId('training_2')).toBe(true)
    expect(isValidId('app.v1')).toBe(true)
  })

  it('rejects path traversal and slashes', () => {
    expect(isValidId('../escape')).toBe(false)
    expect(isValidId('a/b')).toBe(false)
    expect(isValidId('a\\b')).toBe(false)
  })

  it('rejects empty and oversized ids', () => {
    expect(isValidId('')).toBe(false)
    expect(isValidId('x'.repeat(129))).toBe(false)
  })
})

describe('isPidAlive', () => {
  it('reports the current process as alive', () => {
    expect(isPidAlive(process.pid)).toBe(true)
  })

  it('reports an obviously-dead pid as dead', () => {
    // PID 0 / negative PIDs are never valid user processes
    expect(isPidAlive(0)).toBe(false)
    expect(isPidAlive(-1)).toBe(false)
    // A very high PID that's almost certainly unallocated
    expect(isPidAlive(2_000_000_000)).toBe(false)
  })
})

describe('writeEntry / readEntry round-trip', () => {
  it('persists and reads back an entry', async () => {
    const e = entry('pet-store')
    await writeEntry(e, tmpDir)
    const got = await readEntry('pet-store', tmpDir)
    expect(got).toEqual(e)
  })

  it('returns null for missing entries', async () => {
    expect(await readEntry('does-not-exist', tmpDir)).toBeNull()
  })

  it('rejects an entry with an invalid id', async () => {
    expect(writeEntry(entry('../bad'), tmpDir)).rejects.toThrow()
  })

  it('rejects entries missing required fields', async () => {
    const bad = { id: 'x', from: 'localhost:5173' } as unknown as RegistryEntry
    expect(writeEntry(bad, tmpDir)).rejects.toThrow()
  })
})

describe('removeEntry', () => {
  it('deletes an existing entry', async () => {
    await writeEntry(entry('pet-store'), tmpDir)
    await removeEntry('pet-store', tmpDir)
    expect(await readEntry('pet-store', tmpDir)).toBeNull()
  })

  it('is a no-op when the entry is missing', async () => {
    await expect(removeEntry('nope', tmpDir)).resolves.toBeUndefined()
  })
})

describe('readAll', () => {
  it('returns an empty list for a missing directory', async () => {
    const ghost = path.join(tmpDir, 'does-not-exist')
    expect(await readAll(ghost)).toEqual([])
  })

  it('returns all valid entries', async () => {
    await writeEntry(entry('pet-store'), tmpDir)
    await writeEntry(entry('training'), tmpDir)
    const all = await readAll(tmpDir)
    expect(all.map(e => e.id).sort()).toEqual(['pet-store', 'training'])
  })

  it('skips and removes malformed JSON files', async () => {
    await fsp.writeFile(path.join(tmpDir, 'broken.json'), '{ not valid')
    await writeEntry(entry('ok'), tmpDir)
    const all = await readAll(tmpDir)
    expect(all.map(e => e.id)).toEqual(['ok'])
    // Malformed file should have been pruned
    expect(await readEntry('broken', tmpDir)).toBeNull()
  })

  it('ignores non-json files', async () => {
    await fsp.writeFile(path.join(tmpDir, 'README'), 'noise')
    await writeEntry(entry('ok'), tmpDir)
    const all = await readAll(tmpDir)
    expect(all.map(e => e.id)).toEqual(['ok'])
  })
})

describe('gcStaleEntries', () => {
  it('removes entries whose PID is dead and keeps live ones', async () => {
    await writeEntry(entry('alive', { pid: process.pid }), tmpDir)
    await writeEntry(entry('dead', { pid: 2_000_000_000 }), tmpDir)
    const removed = await gcStaleEntries(tmpDir)
    expect(removed).toBe(1)
    const survivors = await readAll(tmpDir)
    expect(survivors.map(e => e.id)).toEqual(['alive'])
  })

  it('returns zero when nothing is stale', async () => {
    await writeEntry(entry('alive'), tmpDir)
    expect(await gcStaleEntries(tmpDir)).toBe(0)
  })

  it('skips entries without a pid (manual entries opt out of GC)', async () => {
    // Build an entry with no pid field at all — pid is optional and its
    // absence opts the entry out of PID-based GC.
    const manual: RegistryEntry = {
      id: 'manual',
      from: 'localhost:5173',
      to: 'manual.localhost',
      cwd: process.cwd(),
      createdAt: new Date().toISOString(),
    }
    await writeEntry(manual, tmpDir)
    // Plus a dead-pid entry to prove GC still works for entries that DO opt in.
    await writeEntry(entry('dead', { pid: 2_000_000_000 }), tmpDir)

    expect(await gcStaleEntries(tmpDir)).toBe(1)
    const survivors = await readAll(tmpDir)
    expect(survivors.map(e => e.id).sort()).toEqual(['manual'])
  })
})

describe('watchRegistry', () => {
  it('fires once on startup with the current entries', async () => {
    await writeEntry(entry('preexisting'), tmpDir)

    const seen: string[][] = []
    const handle = watchRegistry(
      (entries) => { seen.push(entries.map(e => e.id).sort()) },
      { dir: tmpDir, debounceMs: 30 },
    )

    // Wait a touch longer than the debounce so the startup fire lands
    await new Promise(r => setTimeout(r, 80))
    handle.close()

    expect(seen.length).toBeGreaterThan(0)
    expect(seen[0]).toEqual(['preexisting'])
  })

  // Skipped on CI: fs.watch (inotify on Linux) doesn't reliably fire
  // for the immediate-burst write pattern this test exercises, even
  // with generous polling. The debounce logic itself is exercised by
  // the `fires once on startup` test which is deterministic.
  const itLocal = process.env.CI === 'true' ? it.skip : it
  itLocal('coalesces rapid changes through the debounce', async () => {
    // Use a generous debounce so a slow CI machine doesn't push individual
    // writes outside the window — that would make each one trigger its own
    // fire and turn this test into a no-op timing check rather than a real
    // coalescing assertion.
    const debounceMs = 250
    const seen: string[][] = []
    const handle = watchRegistry(
      (entries) => { seen.push(entries.map(e => e.id).sort()) },
      { dir: tmpDir, debounceMs },
    )

    // Drain the startup fire first
    await new Promise(r => setTimeout(r, debounceMs + 60))
    const seenAfterStartup = seen.length

    // Burst of writes within the debounce window
    await writeEntry(entry('a'), tmpDir)
    await writeEntry(entry('b'), tmpDir)
    await writeEntry(entry('c'), tmpDir)

    // Poll for the coalesced fire to land. CI filesystems (especially
    // GHA Linux runners) are slower than dev machines, so a fixed wait
    // sometimes misses the fire entirely. Poll up to ~2s.
    const deadline = Date.now() + 2000
    while (seen.length === seenAfterStartup && Date.now() < deadline)
      await new Promise(r => setTimeout(r, 50))
    // Small grace window in case a second fire is still in flight
    await new Promise(r => setTimeout(r, debounceMs + 100))
    handle.close()

    const burstFires = seen.length - seenAfterStartup
    // 3 writes in a 250ms window must coalesce. Allow up to 2 fires to
    // account for an occasional rename-event straggler, but never N=3.
    expect(burstFires).toBeGreaterThan(0)
    expect(burstFires).toBeLessThanOrEqual(2)
    // The final state should reflect all three writes
    expect(seen[seen.length - 1]).toEqual(['a', 'b', 'c'])
  })

  it('reflects deletions', async () => {
    await writeEntry(entry('keep'), tmpDir)
    await writeEntry(entry('drop'), tmpDir)

    const seen: string[][] = []
    const handle = watchRegistry(
      (entries) => { seen.push(entries.map(e => e.id).sort()) },
      { dir: tmpDir, debounceMs: 30 },
    )

    await new Promise(r => setTimeout(r, 80))
    await removeEntry('drop', tmpDir)
    // Poll for the watcher to reflect the deletion rather than asserting after a
    // fixed wait: fs.watch latency + the debounce vary under load, and a too-tight
    // fixed wait was the source of intermittent failures.
    const deadline = Date.now() + 2000
    while (Date.now() < deadline && JSON.stringify(seen[seen.length - 1]) !== JSON.stringify(['keep']))
      await new Promise(r => setTimeout(r, 25))
    handle.close()

    expect(seen[seen.length - 1]).toEqual(['keep'])
  })

  it('detects auth-only updates in watchRegistry and supports concurrent writes', async () => {
    await Promise.all([
      writeEntry(entry('auth-app', { auth: { users: [{ username: 'a', password: '1' }] } }), tmpDir),
      writeEntry(entry('auth-app', { auth: { users: [{ username: 'a', password: '1' }] } }), tmpDir),
    ])

    const seenAuth: Array<string | undefined> = []
    const handle = watchRegistry(
      (entries) => {
        const match = entries.find(e => e.id === 'auth-app')
        seenAuth.push(match?.auth?.users?.[0]?.password)
      },
      { dir: tmpDir, debounceMs: 25, pollMs: 50 },
    )

    const deadline1 = Date.now() + 1000
    while (seenAuth.length === 0 && Date.now() < deadline1)
      await new Promise(r => setTimeout(r, 20))

    await writeEntry(entry('auth-app', { auth: { users: [{ username: 'a', password: '2' }] } }), tmpDir)
    const deadline2 = Date.now() + 1500
    while (seenAuth[seenAuth.length - 1] !== '2' && Date.now() < deadline2)
      await new Promise(r => setTimeout(r, 25))
    handle.close()

    expect(seenAuth[seenAuth.length - 1]).toBe('2')
  })

  it('supports redirect entries and leaves mismatched files intact on read', async () => {
    const redir: RegistryEntry = {
      id: 'redir-app',
      to: 'www.example.test',
      redirect: { to: 'https://example.test', status: 301 },
      cwd: process.cwd(),
      createdAt: new Date().toISOString(),
    }
    await writeEntry(redir, tmpDir)
    const all = await readAll(tmpDir)
    expect(all.find(e => e.id === 'redir-app')?.redirect).toEqual({ to: 'https://example.test', status: 301 })

    // A file whose internal id does not match filename is ignored on read but not deleted
    const mismatchPath = path.join(tmpDir, 'mismatched.json')
    await fsp.writeFile(mismatchPath, JSON.stringify({ ...redir, id: 'other-id' }), 'utf8')
    const afterMismatch = await readAll(tmpDir)
    expect(afterMismatch.find(e => e.id === 'other-id')).toBeUndefined()
    expect(await fsp.access(mismatchPath).then(() => true, () => false)).toBe(true)
  })
})
