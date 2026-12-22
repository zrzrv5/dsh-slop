import { existsSync, readFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { transform } from 'lightningcss'
import { defineConfig } from 'tsdown'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

/** `name@version` of the installed package that a module belongs to. */
function packageOf(id: string): string | undefined {
  if (!id.includes('/node_modules/')) return undefined
  for (let directory = dirname(id); directory !== dirname(directory); directory = dirname(directory)) {
    const path = join(directory, 'package.json')
    if (!existsSync(path)) continue
    const { name, version } = JSON.parse(readFileSync(path, 'utf8')) as { name?: string; version?: string }
    if (name !== undefined && version !== undefined) return `${name}@${version}`
  }
  throw new Error(`No package for ${id}`)
}

export function dshClientBuild(PACKAGE_ID: string, entry: string, outDir = 'lib') {
const CSS_PREFIX = '\0dsh-slop-css:'
const CSS_SUFFIX = '.mjs'
// DSH's shared module table supplies these; bundling a copy breaks React identity.
const requested = new Set([
  'react', 'react/jsx-runtime', 'react-dom', 'react-dom/client',
  '@deepseek-ai/dsh-client-ui-primitives', '@deepseek-ai/dsh-client-ui-primitives/client',
])

/**
 * DSH dynamic clients are closure factories, not ordinary browser ESM. This
 * standalone-workspace preset implements the pinned loader contract and keeps
 * React identity in DSH's module table. Product CSS is injected once when the
 * factory loads, matching upstream dynamic UI packages.
 */
return defineConfig({
  entry: { client: entry },
  outDir,
  format: 'cjs',
  platform: 'browser',
  target: 'es2023',
  fixedExtension: false,
  dts: false,
  sourcemap: true,
  clean: false,
  deps: {
    neverBundle: specifier => requested.has(specifier),
    alwaysBundle: specifier => !requested.has(specifier),
  },
  define: {
    'process.env.NODE_ENV': JSON.stringify(process.env.NODE_ENV ?? 'production'),
    'import.meta.env.MODE': JSON.stringify(process.env.NODE_ENV ?? 'production'),
    'import.meta.env': JSON.stringify({ MODE: process.env.NODE_ENV ?? 'production' }),
  },
  plugins: [{
    // Every client names what it contains. `scripts/third-party-notices.mjs` compares this with the notices.
    name: 'dsh-slop-bundled-packages',
    generateBundle(_options, bundle) {
      for (const chunk of Object.values(bundle)) {
        if (chunk.type !== 'chunk') continue
        const used = Object.entries(chunk.modules).flatMap(([id, module]) => module.renderedLength > 0 ? packageOf(id.replaceAll('\\', '/')) ?? [] : [])
        chunk.code += `\n/*! Bundled packages: ${[...new Set(used)].sort().join(' ') || 'none'} */\n`
      }
    },
  }, {
    name: 'dsh-slop-global-css-inline',
    resolveId(source, importer) {
      if (!source.endsWith('.css') || importer === undefined) return null
      // Relative, because this name ends up in the shipped file.
      return `${CSS_PREFIX}${relative(ROOT, resolve(dirname(importer), source)).replaceAll('\\', '/')}${CSS_SUFFIX}`
    },
    async load(id) {
      if (!id.startsWith(CSS_PREFIX)) return null
      const path = id.slice(CSS_PREFIX.length, -CSS_SUFFIX.length), filename = resolve(ROOT, path)
      this.addWatchFile(filename)
      const source = await readFile(filename, 'utf8')
      const compiled = filename.endsWith('.module.css') ? transform({ filename, code: Buffer.from(source), cssModules: true }) : undefined
      const css = compiled?.code.toString() ?? source
      const classes = Object.fromEntries(Object.entries(compiled?.exports ?? {}).map(([key, value]) => [key, value.name]))
      return [
        `const css = ${JSON.stringify(css)};`,
        `const tagId = ${JSON.stringify(`${PACKAGE_ID}/${path}`)};`,
        'if (typeof document !== "undefined" && document.querySelector(`style[data-plugin-css="${tagId}"]`) === null) {',
        '  const tag = document.createElement("style");',
        `  tag.dataset.plugin = ${JSON.stringify(PACKAGE_ID)};`,
        '  tag.dataset.pluginCss = tagId;',
        '  tag.textContent = css;',
        '  document.head.appendChild(tag);',
        '}',
        `export default ${JSON.stringify(classes)};`,
      ].join('\n')
    },
  }],
  outputOptions: {
    entryFileNames: 'client.js',
    banner: `window.__ModuleLoader__.load({ id: ${JSON.stringify(PACKAGE_ID)}, factory: (require) => {`,
    footer: 'return module.exports; } });',
    intro: 'var module = { exports: {} }; var exports = module.exports;',
  },
})

}
