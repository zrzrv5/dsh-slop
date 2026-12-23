#!/usr/bin/env node
/**
 * The licences of packages whose code is inside our own files. Other dependencies are installed
 * as packages and bring their own licence file.
 *
 * `node scripts/third-party-notices.mjs` checks THIRD_PARTY_NOTICES.md against the built files;
 * `--write` brings it up to date. The pack script makes the same check on the files it ships.
 */
import { readFile, readdir, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const NOTICES = join(root, 'THIRD_PARTY_NOTICES.md')

const STORE = join(root, 'node_modules/.pnpm')
const manifestOf = async (folder, name) => JSON.parse(await readFile(join(STORE, folder, 'node_modules', name, 'package.json'), 'utf8'))

/**
 * Packages named by a built file: by our client build, or by the comments a bundler leaves.
 * pnpm shortens the names of its folders on Windows, so a version comes from the package itself.
 */
export async function bundledIn(code, versionIn = async (folder, name) => (await manifestOf(folder, name)).version) {
  const found = new Set()
  for (const [, list] of code.matchAll(/\/\*! Bundled packages: ([^*]+) \*\//gu)) for (const item of list.split(' ')) if (item !== 'none') found.add(item)
  for (const [, folder, name] of code.matchAll(/\/\/#region [^\n]*node_modules\/\.pnpm\/([^/\n]+)\/node_modules\/((?:@[^/\n]+\/)?[^/\n]+)\//gu)) found.add(`${name}@${await versionIn(folder, name)}`)
  return found
}

/** Every package inside the JavaScript below `directory`, which holds one folder per own package. */
async function bundledBelow(directory, own) {
  const found = new Set()
  for (const name of own) {
    for (const folder of ['lib', 'dist']) {
      const files = await readdir(join(directory, name, folder), { recursive: true }).catch(() => [])
      for (const file of files) {
        if (!/\.[cm]?js$/u.test(file)) continue
        const code = await readFile(join(directory, name, folder, file), 'utf8')
        if (code.startsWith('window.__ModuleLoader__.load(') && !code.includes('/*! Bundled packages: ')) throw new Error(`${name}/${folder}/${file} does not say what it contains. Build it with scripts/dsh-client-build.ts.`)
        for (const item of await bundledIn(code)) found.add(item)
      }
    }
  }
  return found
}

async function licenceOf(item) {
  const at = item.lastIndexOf('@'), name = item.slice(0, at)
  // A folder name starts like its package, but how much of it is left depends on the system.
  const start = name.replace('/', '+').slice(0, 20)
  let folder
  for (const entry of await readdir(STORE)) if (entry.startsWith(start) && (await manifestOf(entry, name).catch(() => undefined))?.version === item.slice(at + 1)) { folder = entry; break }
  if (folder === undefined) throw new Error(`${item} is not installed`)
  const directory = join(STORE, folder, 'node_modules', name)
  const file = (await readdir(directory)).find(entry => /^licen[cs]e(?:\.|$)/iu.test(entry))
  if (file === undefined) throw new Error(`${item} has no licence file`)
  const { license } = JSON.parse(await readFile(join(directory, 'package.json'), 'utf8'))
  return { name, version: item.slice(at + 1), license, text: (await readFile(join(directory, file), 'utf8')).replaceAll('\r\n', '\n').trim() }
}

async function noticesFor(items) {
  const byText = new Map()
  for (const item of [...items].sort()) {
    const { name, version, license, text } = await licenceOf(item)
    const same = byText.get(text)
    if (same === undefined) byText.set(text, { license, packages: [`${name} ${version}`] })
    else same.packages.push(`${name} ${version}`)
  }
  const sections = [...byText].map(([text, { license, packages }]) => `## ${packages.join(', ')}\n\n${license}\n\n\`\`\`text\n${text}\n\`\`\`\n`)
  return `# Third-party notices\n\nThe files of DSH-SLOP contain code of these packages. Written by \`node scripts/third-party-notices.mjs --write\`.\n\n${sections.join('\n')}`
}

/** Throws when THIRD_PARTY_NOTICES.md does not match what the files below `directory` contain. */
export async function verifyNotices(directory, own) {
  const items = await bundledBelow(directory, own), written = (await readFile(NOTICES, 'utf8').catch(() => '')).replaceAll('\r\n', '\n')
  if (items.size === 0) throw new Error(`No built client found below ${directory}. Run pnpm build first.`)
  const missing = [...items].filter(item => !new RegExp(`^## (?:.*, )?${item.replace(/@(?=[^@]*$)/u, ' ').replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')}(?:,|$)`, 'mu').test(written))
  if (missing.length > 0) throw new Error(`THIRD_PARTY_NOTICES.md lacks ${missing.join(', ')}. Run node scripts/third-party-notices.mjs --write.`)
  if (written !== await noticesFor(items)) throw new Error('THIRD_PARTY_NOTICES.md is out of date. Run node scripts/third-party-notices.mjs --write.')
  return items
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const directory = join(root, 'packages'), own = await readdir(directory)
  if (process.argv.includes('--write')) await writeFile(NOTICES, await noticesFor(await bundledBelow(directory, own)))
  process.stdout.write(`Notices cover ${(await verifyNotices(directory, own)).size} bundled packages.\n`)
}
