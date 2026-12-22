// Bundle the demo with everything inlined and serve it on localhost: node packages/atom-view/demo/serve.mjs [port]
import { createServer } from 'node:http'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gzipSync } from 'node:zlib'
import { build } from 'tsdown'

const here = fileURLToPath(new URL('.', import.meta.url)), out = await mkdtemp(join(tmpdir(), 'atom-view-demo-'))
const bundle = (entry, outDir, minify) => build({
  cwd: here, config: false, entry, outDir, format: 'esm', platform: 'browser', dts: false, minify, logLevel: 'warn', fixedExtension: false,
  deps: { alwaysBundle: [/.*/], onlyBundle: false },
})
if (process.argv.includes('--size')) {
  await bundle({ index: join(here, '../src/index.ts') }, join(out, 'package'), true)
  const code = await readFile(join(out, 'package/index.js'))
  console.log(`package with three.js: ${(code.length / 1024).toFixed(0)} KiB minified, ${(gzipSync(code).length / 1024).toFixed(0)} KiB gzip`)
  await rm(out, { recursive: true, force: true })
  process.exit(0)
}
await bundle({ main: join(here, 'main.ts') }, join(out, 'demo'), false)
const server = createServer(async (request, response) => {
  const path = new URL(request.url, 'http://localhost').pathname
  try {
    if (path === '/') response.setHeader('content-type', 'text/html').end(await readFile(join(here, 'index.html')))
    else if (path === '/main.js') response.setHeader('content-type', 'text/javascript').end(await readFile(join(out, 'demo/main.js')))
    else if (path === '/frames' && process.env.FRAMES) response.end(await readFile(process.env.FRAMES))
    else response.writeHead(404).end()
  } catch (error) { response.writeHead(500).end(String(error)) }
})
server.listen(Number(process.argv[2]) || 0, '127.0.0.1', () => { console.log(`http://localhost:${server.address().port}/`) })
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => { server.close(); void rm(out, { recursive: true, force: true }).then(() => process.exit(0)) })
