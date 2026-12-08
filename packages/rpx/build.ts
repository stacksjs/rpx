import { dts } from 'bun-plugin-dtsx'
import { chmod, readFile, rm } from 'node:fs/promises'

console.log('Building...')

await rm('./dist', { recursive: true, force: true })

const libBuild = await Bun.build({
  entrypoints: ['./src/index.ts'],
  outdir: './dist',
  format: 'esm',
  target: 'node',
  minify: true,
  splitting: true,
  external: ['@zig-utils/anti-virus'],
  plugins: [dts()],
})
if (!libBuild.success) {
  console.error('Library build failed:', libBuild.logs)
  throw new Error('Failed to build @stacksjs/rpx library')
}

const cliBuild = await Bun.build({
  entrypoints: ['./bin/cli.ts'],
  outdir: './dist/bin',
  format: 'esm',
  target: 'node',
  minify: true,
  external: ['@zig-utils/anti-virus'],
  banner: '#!/usr/bin/env bun',
})
if (!cliBuild.success) {
  console.error('CLI build failed:', cliBuild.logs)
  throw new Error('Failed to build @stacksjs/rpx CLI')
}

const cliOutput = await readFile('./dist/bin/cli.js', 'utf8')
const shebangs = cliOutput.match(/^#!.*$/gm) ?? []
if (!cliOutput.startsWith('#!/usr/bin/env bun\n') || shebangs.length !== 1)
  throw new Error(`Built rpx CLI must contain exactly one first-line Bun shebang; found ${shebangs.length}.`)

await chmod('./dist/bin/cli.js', 0o755)

console.log('Built')
