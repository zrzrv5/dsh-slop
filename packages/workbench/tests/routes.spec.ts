import { createServer, type RequestListener, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { MachineIoError, type MachineFiles, type MachineIoErrorCode } from '@dsh-slop/workbench-contract'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { apply, type Config } from '../src/index.ts'
import { EchoTerminals, MemoryFiles } from './fixtures.ts'

const NONCE = 'n'.repeat(32)
const closers: (() => Promise<unknown> | unknown)[] = []
afterEach(async () => { for (const close of closers.splice(0).reverse()) await close() })

/** The parts of a DSH Host that the workbench uses. `machine` switches the Machine component. */
async function host(features: Partial<Config> = {}, files: MachineFiles = new MemoryFiles().api) {
  const home = await mkdtemp(join(tmpdir(), 'slop-workbench-'))
  closers.push(async () => { await rm(home, { recursive: true, force: true }) })
  const routes = new Map<string, RequestListener>()
  const effect = (run: () => (() => unknown)): void => { closers.push(run()) }
  let attach: ((scoped: Context) => void) | undefined
  const warnings: unknown[] = []
  const context = {
    effect, logger: { warn: (error: unknown) => { warnings.push(error) } },
    slopRuntime: { nonce: NONCE, trustedHosts: [] },
    webServer: { register: ({ path, handler }: { path: string; handler: RequestListener }) => { routes.set(path, handler); return () => { routes.delete(path) } } },
    inject: (_names: string[], callback: (scoped: Context) => void) => { attach = callback },
  }
  await apply(context as unknown as Context, { productHome: home, dataRoot: join(home, 'slop'), files: true, terminal: false, ...features } as Config)
  const server: Server = createServer((request, response) => {
    const route = routes.get(request.url!.split('?')[0]!)
    if (route === undefined) { response.writeHead(404); response.end(); return }
    route(request, response)
  })
  await new Promise<void>(resolve => { server.listen(0, '127.0.0.1', resolve) })
  closers.push(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve) }))
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const machine = {
    on: () => {
      const undo: (() => unknown)[] = []
      attach!({ slopMachineIo: { files, terminals: new EchoTerminals() }, slopApplication: { invoke: async () => ({ ok: true, value: [] }) }, effect: (run: () => () => unknown) => { undo.push(run()) } } as unknown as Context)
      return async () => { for (const stop of undo) await stop() }
    },
  }
  const post = async (operation: string, body: unknown, headers: Record<string, string> = {}, query = '') => await fetch(`${origin}/dsh-slop/workbench/${operation}${query}`, {
    method: 'POST', headers: { origin, 'content-type': 'application/json', 'x-dsh-slop-csrf': NONCE, ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body),
  })
  return { origin, post, machine, routes, warnings }
}

const at = (path: string) => ({ machineId: 'm', path })

describe('workbench routes', () => {
  it('admits only this browser: nonce, Origin, method, media type, no query and a bounded body', async () => {
    const { origin, post, machine } = await host()
    machine.on()
    expect((await post('list', at('/'))).status).toBe(200)
    expect((await post('list', at('/'), { 'x-dsh-slop-csrf': 'x'.repeat(32) })).status).toBe(403)
    expect((await post('list', at('/'), { origin: 'https://example.com' })).status).toBe(403)
    expect((await post('list', at('/'), { 'content-type': 'text/plain' })).status).toBe(415)
    expect((await post('list', at('/'), {}, '?path=/etc')).status).toBe(400)
    expect((await post('list', { ...at('/'), extra: 1 })).status).toBe(400)
    expect((await post('list', at('relative'))).status).toBe(400)
    expect((await post('list', '{')).status).toBe(400)
    expect((await post('list', at(`/${'a'.repeat(70_000)}`))).status).toBe(413)
    expect((await fetch(`${origin}/dsh-slop/workbench/list`, { headers: { origin, 'x-dsh-slop-csrf': NONCE } })).status).toBe(405)
  })

  it('keeps an undecodable name intact in both directions', async () => {
    const files = new MemoryFiles()
    const name = 'r\udce9sum\udce9'
    files.put(`/data/${name}`, 'x')
    const { post, machine } = await host({}, files.api)
    machine.on()
    const page = await (await post('list', at('/data'))).json() as { entries: { name: string }[] }
    expect(page.entries[0]!.name).toBe(name)
    expect((await post('read', at(`/data/${name}`))).status).toBe(200)
  })

  it('refuses a save over another version and leaves the file alone', async () => {
    const files = new MemoryFiles()
    files.put('/in', 'one')
    const { post, machine } = await host({}, files.api)
    machine.on()
    const save = (text: string, expected: string | null) => post('save', { ...at('/in'), text, encoding: 'utf-8', eol: '\n', expected })
    const refused = await save('two', 'old')
    expect([refused.status, (await refused.json() as { code: string }).code]).toEqual([409, 'stale-version'])
    expect((await save('two', null)).status).toBe(409)
    expect(files.texts.get('/in')!.text).toBe('one')
    expect((await save('two', files.texts.get('/in')!.version)).status).toBe(200)
    expect(files.texts.get('/in')!.text).toBe('two')
  })

  it.each<[MachineIoErrorCode, number]>([['not-connected', 503], ['busy', 429], ['permission-denied', 403], ['transport', 502], ['no-space', 507]])('answers %s with %i and its code', async (code, status) => {
    const files = new MemoryFiles()
    files.failure = new MachineIoError(code, 'Why')
    const { post, machine } = await host({}, files.api)
    machine.on()
    const response = await post('stat', at('/in'))
    expect([response.status, await response.json()]).toEqual([status, { error: 'Why', code }])
  })

  it('does not repeat an unexpected error to the browser', async () => {
    const { post, machine, warnings } = await host({}, { ...new MemoryFiles().api, stat: async () => { throw new Error('/secret/path') } })
    machine.on()
    const response = await post('stat', at('/in'))
    expect(response.status).toBe(500)
    expect(await response.text()).not.toContain('secret')
    expect(warnings).toHaveLength(1)
  })

  it('stops a read when the browser leaves, but finishes a change', async () => {
    const reading = Promise.withResolvers<AbortSignal>()
    const writing = Promise.withResolvers<void>()
    const written = vi.fn()
    const files: MachineFiles = {
      ...new MemoryFiles().api,
      list: async (_at, options) => { reading.resolve(options!.signal!); return await new Promise((_, reject) => { options!.signal!.addEventListener('abort', () => { reject(new MachineIoError('aborted', 'Cancelled')) }) }) },
      createDirectory: async () => { writing.resolve(); await new Promise(resolve => { setTimeout(resolve, 50) }); written() },
    }
    const { origin, machine } = await host({}, files)
    machine.on()
    const leave = new AbortController()
    const send = (operation: string) => fetch(`${origin}/dsh-slop/workbench/${operation}`, { method: 'POST', signal: leave.signal, headers: { origin, 'content-type': 'application/json', 'x-dsh-slop-csrf': NONCE }, body: JSON.stringify(at('/new')) }).catch(() => undefined)
    const pending = [send('list'), send('mkdir')]
    const signal = await reading.promise
    await writing.promise
    leave.abort()
    await Promise.all(pending)
    await vi.waitFor(() => { expect(signal.aborted).toBe(true); expect(written).toHaveBeenCalledOnce() })
  })

  it('follows the Machine component off and on', async () => {
    const { post, machine } = await host({ terminal: true })
    const code = async (operation: string, body: unknown) => { const response = await post(operation, body); return [response.status, (await response.json() as { code?: string }).code] }
    const terminal = { sessionId: 's', machineId: 'm', machineName: 'Nova' }
    expect(await code('list', at('/'))).toEqual([503, 'machine-off'])
    const off = machine.on()
    expect(await code('list', at('/'))).toEqual([200, undefined])
    expect(await code('terminal', terminal)).toEqual([200, undefined])
    await off()
    expect(await code('list', at('/'))).toEqual([503, 'machine-off'])
    expect(await code('terminal', terminal)).toEqual([503, 'machine-off'])
  })

  it('registers nothing for a part that is off', async () => {
    const terminalOnly = await host({ files: false, terminal: true })
    expect([...terminalOnly.routes.keys()].map(path => path.split('/').at(-1))).toEqual(['features', 'terminal'])
    expect((await host({ terminal: false })).routes.has('/dsh-slop/workbench/terminal')).toBe(false)
  })
})
