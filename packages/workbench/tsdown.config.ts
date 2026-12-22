import { defineConfig } from 'tsdown'
import { dshClientBuild } from '../../scripts/dsh-client-build.ts'

const PACKAGE_ID = '@dsh-slop/workbench'
const client = dshClientBuild(PACKAGE_ID, 'src/client/index.ts')
const editor = 'client.editor.js'

export default [
  defineConfig({
    // DSH's terminal starts `machine-terminal.mjs` as a program of its own.
    entry: { index: 'src/index.ts', 'machine-terminal': 'src/launcher/main.ts' },
    format: 'esm', outDir: 'dist', dts: { entry: 'src/index.ts' }, clean: true,
  }),
  client,
  // CodeMirror loads with the first opened file. The client asks for it with `require.async`.
  {
    ...client,
    entry: { 'client.editor': 'src/client/editor/index.ts' },
    minify: true,
    outputOptions: {
      ...(client.outputOptions as object),
      entryFileNames: editor,
      banner: `window.__ModuleLoader__.load({ id: ${JSON.stringify(PACKAGE_ID)}, chunk: ${JSON.stringify(editor)}, factory: (require) => {`,
    },
  },
]
