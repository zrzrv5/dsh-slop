import { readFile } from 'node:fs/promises'
import { basename, dirname, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { transform } from 'lightningcss'
import { defineConfig } from 'tsdown'

const ROOT = dirname(fileURLToPath(import.meta.url))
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
      // Relative, because this name ends up in the shipped source map.
      return source.endsWith('.module.css') && importer !== undefined ? `${PREFIX}${relative(ROOT, resolve(dirname(importer), source)).replaceAll('\\', '/')}.mjs` : null
    },
    async load(id) {
      if (!id.startsWith(PREFIX)) return null
      const filename = resolve(ROOT, id.slice(PREFIX.length, -'.mjs'.length))
      this.addWatchFile(filename)
      const { code, exports } = transform({ filename: basename(filename), code: await readFile(filename), cssModules: { pattern: 'slop-tv-[hash]-[local]' }, minify: true })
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
