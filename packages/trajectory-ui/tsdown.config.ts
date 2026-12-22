import { readFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { transform } from 'lightningcss'
import { defineConfig } from 'tsdown'

const PREFIX = '\0trajectory-ui-css:'

/** CSS modules become class names plus one style element added on first import, so the package is a single file to load. */
export default defineConfig({
  entry: 'src/index.ts',
  format: 'esm',
  platform: 'browser',
  dts: true,
  fixedExtension: true,
  outDir: 'dist',
  plugins: [{
    name: 'css-modules',
    resolveId(source, importer) {
      return source.endsWith('.module.css') && importer !== undefined ? `${PREFIX}${resolve(dirname(importer), source)}.mjs` : null
    },
    async load(id) {
      if (!id.startsWith(PREFIX)) return null
      const filename = id.slice(PREFIX.length, -'.mjs'.length)
      this.addWatchFile(filename)
      const { code, exports } = transform({ filename: filename.slice(filename.lastIndexOf('/') + 1), code: await readFile(filename), cssModules: { pattern: 'slop-tv-[hash]-[local]' }, minify: true })
      const classes = Object.fromEntries(Object.entries(exports ?? {}).map(([name, value]) => [name, value.name]))
      return [
        'if (typeof document !== "undefined") {',
        '  const tag = document.createElement("style")',
        '  tag.dataset.slopTrajectoryUi = ""',
        `  tag.textContent = ${JSON.stringify(code.toString())}`,
        '  document.head.append(tag)',
        '}',
        `export default ${JSON.stringify(classes)}`,
      ].join('\n')
    },
  }],
})
