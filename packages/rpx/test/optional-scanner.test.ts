/**
 * `@zig-utils/anti-virus` is an optional peer. ts-cloud compiles the published
 * rpx into a gateway binary on hosts that do not have it, so the package as we
 * build it must bundle again without it.
 */
import { afterAll, beforeAll, expect, it } from 'bun:test'
import * as fsp from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'

let dir: string

beforeAll(async () => {
  dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'rpx-optional-scanner-'))
})
afterAll(async () => {
  await fsp.rm(dir, { recursive: true, force: true })
})

it('bundles the published scanner without its optional peer', async () => {
  // The same options as build.ts, which is where the name used to be inlined.
  const published = await Bun.build({
    entrypoints: [path.join(import.meta.dir, '../src/scan.ts')],
    outdir: dir,
    format: 'esm',
    target: 'node',
    minify: true,
    external: ['@zig-utils/anti-virus'],
  })
  expect(published.success).toBe(true)

  const downstream = await Bun.build({ entrypoints: [published.outputs[0].path], target: 'bun', minify: true, throw: false })
  expect(downstream.logs.map(log => log.message)).toEqual([])
  expect(downstream.success).toBe(true)
})
