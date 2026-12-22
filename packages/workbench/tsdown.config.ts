import { defineConfig } from 'tsdown'
import { dshClientBuild } from '../../scripts/dsh-client-build.ts'

const PACKAGE_ID = '@dsh-slop/workbench'
const client = dshClientBuild(PACKAGE_ID, 'src/client/index.ts')

/** A part of the client that loads when it is first needed. The client asks for it with `require.async`. */
const chunk = (name: string, entry: string) => ({
  ...client,
  entry: { [`client.${name}`]: entry },
  minify: true,
  outputOptions: {
    ...(client.outputOptions as object),
    entryFileNames: `client.${name}.js`,
    banner: `window.__ModuleLoader__.load({ id: ${JSON.stringify(PACKAGE_ID)}, chunk: ${JSON.stringify(`client.${name}.js`)}, factory: (require) => {`,
  },
})

export default [
  defineConfig({
    // DSH's terminal starts `machine-terminal.mjs` as a program of its own.
    entry: { index: 'src/index.ts', 'machine-terminal': 'src/launcher/main.ts' },
    format: 'esm', outDir: 'dist', dts: { entry: 'src/index.ts' }, clean: true,
  }),
  client,
  chunk('editor', 'src/client/editor/index.ts'), // CodeMirror
  chunk('viewer', 'src/client/trajectory/chunk.ts'), // three.js
]
