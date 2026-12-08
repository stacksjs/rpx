import { dts } from 'bun-plugin-dtsx'
import { rm } from 'node:fs/promises'

console.log('Building bun-plugin...')

await rm('./dist', { recursive: true, force: true })

const result = await Bun.build({
  entrypoints: ['./src/index.ts'],
  outdir: './dist',
  format: 'esm',
  target: 'bun',
  external: ['@stacksjs/rpx'],
  plugins: [dts()],
})
if (!result.success) {
  console.error('bun-plugin build failed:', result.logs)
  throw new Error('Failed to build bun-plugin-rpx')
}

console.log('Built bun-plugin')
