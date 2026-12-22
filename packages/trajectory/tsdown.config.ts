import { defineConfig } from 'tsdown'

const shared = { format: 'esm', platform: 'node', outDir: 'dist' } as const

// Two builds rather than two entries: shared chunks would make the worker depend on its neighbours.
export default defineConfig([
  { ...shared, entry: ['src/index.ts'], dts: true },
  { ...shared, entry: ['src/worker.ts'], dts: false, clean: false },
])
