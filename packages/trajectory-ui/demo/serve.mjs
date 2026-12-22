// Development only: `pnpm --filter @dsh-slop/trajectory-ui demo [port]`. Vite comes with the repository's Vitest.
import { fileURLToPath } from 'node:url'
import { createViteServer } from 'vitest/node'

const path = relative => fileURLToPath(new URL(relative, import.meta.url))
// DSH's own colours, from the pinned release that pnpm installed.
const themeStyles = path('../../../node_modules/.pnpm/node_modules/@deepseek-ai/dsh-client-ui-theme/src/styles')
const server = await createViteServer({
  configFile: false, root: path('.'), cacheDir: path('../node_modules/.vite-demo'),
  resolve: {
    dedupe: ['react', 'react-dom'],
    alias: {
      'dsh-theme': themeStyles,
      '@dsh-slop/workbench-contract': path('../../workbench-contract/src/index.ts'),
      '@dsh-slop/atom-view': path('../../atom-view/src/index.ts'),
    },
  },
  server: { host: '127.0.0.1', port: Number(process.argv[2] ?? 5199), strictPort: true, fs: { allow: [path('../../..')] } },
})
await server.listen()
server.printUrls()
