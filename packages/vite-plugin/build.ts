import { dts } from 'bun-plugin-dtsx'

console.log('Building vite-plugin...')

const result = await Bun.build({
  entrypoints: ['./src/index.ts'],
  outdir: './dist',
  format: 'esm',
  target: 'node',
  external: ['@stacksjs/rpx', 'vite'],
  plugins: [dts()],
})
if (!result.success) {
  console.error('vite-plugin build failed:', result.logs)
  throw new Error('Failed to build vite-plugin-rpx')
}

console.log('Built vite-plugin')
