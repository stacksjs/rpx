import { dts } from 'bun-plugin-dtsx'

console.log('Building bun-plugin...')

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
