// @vitest-environment jsdom
import { MachineIoError } from '@dsh-slop/workbench-contract'
import { describe, expect, it, vi } from 'vitest'
import { asFailure, createCall, WorkbenchError, type FailureCode, type WorkbenchCall } from '../src/client/api.ts'
import { Documents, tabKey, tabTitle } from '../src/client/documents.ts'
import * as editor from '../src/client/editor/index.ts'
import { FileDocument } from '../src/client/file-document.ts'
import { FilesController, type FilesPreference } from '../src/client/files-controller.ts'
import { en, zh } from '../src/client/locales.ts'
import { treeOf } from '../src/client/MachineFiles.tsx'
import { crumbs, displayName, nameProblem, resolvePath } from '../src/client/paths.ts'
import { MemoryFiles } from './fixtures.ts'

/** The Host's answers without HTTP. `cut` loses the next answer, before or after the Host acted. */
function host(files = new MemoryFiles()) {
  const state: { cut?: 'before' | 'after' } = {}
  const calls: string[] = []
  const api = files.api
  const run = async (operation: string, request: { path: string; cursor?: string } & Record<string, unknown>): Promise<unknown> => {
    const at = { machineId: 'm', path: request.path }
    if (operation === 'home') return { path: '/home/ada' }
    if (operation === 'list') return await api.list(at)
    if (operation === 'stat') return await api.stat(at)
    if (operation === 'read') return await api.readText(at)
    if (operation === 'save') return await api.writeText(at, request as never, request['expected'] as never)
    if (operation === 'remove') { await api.remove(at, request['expected'] as never); return { ok: true } }
    return { ok: true }
  }
  const call = (async (operation: string, request: never) => {
    calls.push(operation)
    const cut = operation === 'save' ? state.cut : undefined
    if (cut !== undefined) delete state.cut
    if (cut === 'before') throw new WorkbenchError('transport', 'Lost')
    try {
      const answer = await run(operation, request)
      if (cut === 'after') throw new WorkbenchError('transport', 'Lost')
      return answer
    } catch (error) { throw error instanceof WorkbenchError ? error : new WorkbenchError((error as { code: FailureCode }).code, (error as Error).message) }
  }) as WorkbenchCall
  return { files, call, calls, state }
}

const labels = () => ({ keep: 'Keep', revert: 'Revert', phrases: {} })
async function open(path: string, parts = host()) {
  const document = new FileDocument({ machineId: 'm', machineName: 'Nova', path }, parts.call, async () => editor, labels)
  await document.load()
  const type = (text: string): void => { document.editor!.replace(text) }
  return { ...parts, document, type, state: () => document.state.getSnapshot() }
}

describe('an open file', () => {
  it.each([
    ['CRLF', 'a\nb\n', '\r\n'],
    ['mixed endings', 'unix\nwindows\r\nold mac\rlast', '\n'],
    ['a form feed and separators', 'a\fb\u2028c\u0085d\n', '\n'],
  ] as const)('keeps %s', async (_name, text, eol) => {
    const parts = host()
    parts.files.put('/f', text, eol)
    const { document, type, files, state } = await open('/f', parts)
    expect([document.editor!.text(), state().dirty]).toEqual([text, false])
    type(`${text}!`)
    expect(await document.save()).toBe(true)
    expect(files.texts.get('/f')).toMatchObject({ text: `${text}!`, eol })
  })

  it('compares instead of overwriting, then saves what the person chose', async () => {
    const parts = host()
    parts.files.put('/f', 'one\n')
    const { document, type, files, state } = await open('/f', parts)
    type('mine\n')
    files.put('/f', 'theirs\n')
    expect(await document.save()).toBe(false)
    expect(state().conflict).toMatchObject({ text: 'theirs\n' })
    expect([files.texts.get('/f')!.text, document.editor!.text()]).toEqual(['theirs\n', 'mine\n'])
    const comparison = document.compareConflict()!
    expect(comparison.text()).toBe('mine\n')
    // A third version arrives while the person decides.
    files.put('/f', 'newer\n')
    expect(await document.overwrite('both\n')).toBe(false)
    expect([files.texts.get('/f')!.text, state().conflict?.text]).toEqual(['newer\n', 'newer\n'])
    expect(await document.overwrite('both\n')).toBe(true)
    expect([files.texts.get('/f')!.text, state().conflict, state().dirty]).toEqual(['both\n', undefined, false])
  })

  it('takes the Machine’s version when asked', async () => {
    const parts = host()
    parts.files.put('/f', 'one\n')
    const { document, type, files, state } = await open('/f', parts)
    type('mine\n')
    files.put('/f', 'theirs\n', '\r\n')
    await document.save()
    document.takeTheirs()
    expect([document.editor!.text(), state().dirty, state().crlf]).toEqual(['theirs\n', false, true])
  })

  it('offers to create a file that was deleted meanwhile', async () => {
    const parts = host()
    parts.files.put('/f', 'one')
    const { document, type, files, state } = await open('/f', parts)
    type('two')
    files.texts.delete('/f')
    expect([await document.save(), state().conflict]).toEqual([false, null])
    expect(await document.overwrite(document.editor!.text())).toBe(true)
    expect(files.texts.get('/f')!.text).toBe('two')
  })

  it.each(['before', 'after'] as const)('keeps the text when the connection breaks %s the Host saved it', async cut => {
    const parts = host()
    parts.files.put('/f', 'one')
    const { document, type, files, state } = await open('/f', parts)
    type('two')
    parts.state.cut = cut
    expect(await document.save()).toBe(false)
    expect([state().saveFailure?.code, state().dirty, document.editor!.text()]).toEqual(['transport', true, 'two'])
    expect(await document.save()).toBe(true)
    expect([files.texts.get('/f')!.text, state().conflict, state().dirty]).toEqual(['two', undefined, false])
  })

  it('notices another change after an interrupted save', async () => {
    const parts = host()
    parts.files.put('/f', 'one')
    const { document, type, files, state } = await open('/f', parts)
    type('two')
    parts.state.cut = 'before'
    await document.save()
    files.put('/f', 'other')
    expect([await document.save(), state().conflict?.text, files.texts.get('/f')!.text]).toEqual([false, 'other', 'other'])
  })

  it('tracks which tabs hold unsaved text', async () => {
    const parts = host()
    parts.files.put('/f', 'one')
    const documents = new Documents()
    const document = documents.ensure('tab', () => new FileDocument({ machineId: 'm', machineName: 'Nova', path: '/f' }, parts.call, async () => editor, labels))
    await vi.waitFor(() => { expect(document.editor).toBeDefined() })
    document.editor!.replace('two')
    expect([...documents.dirty.getSnapshot()]).toEqual(['tab'])
    document.editor!.replace('one')
    expect(documents.dirty.getSnapshot().size).toBe(0)
    document.editor!.replace('two')
    documents.close('tab')
    expect(documents.dirty.getSnapshot().size).toBe(0)
  })
})

describe('the files tab', () => {
  const memory = (value: FilesPreference = {}) => ({ read: () => value, write: (next: FilesPreference) => { value = next } })

  it('starts at the home folder and returns to the last Machine and folder', async () => {
    const parts = host()
    parts.files.put('/home/ada/in', 'x')
    const preference = memory()
    const files = new FilesController(parts.call, preference)
    files.restore(['m', 'other'])
    expect(files.state.getSnapshot().machineId).toBeUndefined()
    files.select('m')
    await vi.waitFor(() => { expect(files.state.getSnapshot().levels['/home/ada']?.entries).toHaveLength(1) })
    files.go('/data')
    await vi.waitFor(() => { expect(preference.read().root).toBe('/data') })
    // A mistyped folder is not remembered.
    parts.files.failure = new MachineIoError('not-found', 'No')
    files.go('/nope')
    await vi.waitFor(() => { expect(files.state.getSnapshot().levels['/nope']?.failure?.code).toBe('not-found') })
    const later = new FilesController(parts.call, preference)
    later.restore(['m', 'other'])
    expect(later.state.getSnapshot()).toMatchObject({ machineId: 'm', root: '/data' })
  })

  it('adds pages, and keeps the last listing when a refresh fails', async () => {
    const entry = (name: string) => ({ name, kind: 'file' as const, size: 1, modifiedAt: 0, mode: 0 })
    let failing = false
    const files = new FilesController((async (_operation: string, request: { cursor?: string }) => {
      if (failing) throw new WorkbenchError('not-connected', 'No')
      return request.cursor === undefined ? { path: '/d', entries: [entry('a'), entry('b')], nextCursor: 'c' } : { path: '/d', entries: [entry('b'), entry('c')] }
    }) as never, memory())
    files.select('m', '/d')
    await vi.waitFor(() => { expect(files.state.getSnapshot().levels['/d']?.next).toBe('c') })
    await files.more('/d')
    const names = () => files.state.getSnapshot().levels['/d']!.entries.map(item => item.name)
    expect([names(), files.state.getSnapshot().levels['/d']!.next]).toEqual([['a', 'b', 'c'], undefined])
    failing = true
    await files.refresh()
    expect([names(), files.state.getSnapshot().levels['/d']!.failure?.code]).toEqual([['a', 'b', 'c'], 'not-connected'])
    failing = false
    await files.resume()
    expect(files.state.getSnapshot().levels['/d']!.failure).toBeUndefined()
  })

  it('ignores an answer for a Machine that is no longer shown', async () => {
    const slow = Promise.withResolvers<unknown>()
    const files = new FilesController((async (_operation: string, request: { machineId: string }) => request.machineId === 'slow' ? await slow.promise : { path: '/', entries: [] }) as never, memory())
    files.select('slow', '/')
    files.select('m', '/')
    slow.resolve({ path: '/', entries: [{ name: 'wrong' }] })
    await vi.waitFor(() => { expect(files.state.getSnapshot().levels['/']).toMatchObject({ loading: false, entries: [] }) })
  })

  it('shows hidden and undecodable names correctly in the tree', () => {
    const entry = (name: string, kind: 'file' | 'directory' = 'file') => ({ name, kind, size: 1, modifiedAt: 0, mode: 0 })
    const state = { root: '/', expanded: [], showHidden: false, levels: { '/': { loading: false, next: 'c', entries: [entry('.x'), entry('r\udce9sum'), entry('d', 'directory')] } } }
    const tree = treeOf(state, () => '')
    expect(tree.entries.map(({ path, name }) => [path, name])).toEqual([['/r\udce9sum', 'r\\xe9sum'], ['/d', 'd']])
    expect([tree.root, tree.directories['']?.omitted, tree.partial.map(item => item.count)]).toEqual(['', 'hidden', [3]])
    expect(treeOf({ ...state, showHidden: true }, () => '').entries).toHaveLength(3)
  })
})

describe('names and paths', () => {
  it('shows bytes and control characters without letting them act', () => {
    expect(displayName('a\udcff\n\u202eb')).toBe('a\\xff\\u{a}\\u{202e}b')
    expect(displayName('冷却 😀')).toBe('冷却 😀')
  })
  it('resolves typed paths', () => {
    expect([resolvePath('/a/b', '../c//d/.'), resolvePath('/a', '/x/../..'), resolvePath('/', 'y')]).toEqual(['/a/c/d', '/', '/y'])
    expect(crumbs('/a/b').map(item => item.path)).toEqual(['/', '/a', '/a/b'])
    expect(['', '..', 'a/b', 'ok'].map(nameProblem)).toEqual(['empty', 'reserved', 'slash', undefined])
  })
  it('gives every file and comparison its own tab, also for undecodable names', () => {
    const file = { machineId: 'm', machineName: 'Nova', path: '/a/r\udce9' }
    const address = (params: Parameters<typeof tabKey>[0]) => `dsh://slop-machine-file/${encodeURIComponent(tabKey(params))}`
    expect([tabTitle(address(file)), tabTitle(address({ ...file, original: '/b/in' })), tabTitle('dsh://other')]).toEqual(['r\\xe9', 'in ↔ r\\xe9', ''])
  })
})

describe('calls to the Host', () => {
  it('reads a new nonce once after the Host restarted', async () => {
    let current = 'a'.repeat(20)
    const sent: string[] = []
    const call = createCall((async (url: string, init?: RequestInit) => {
      if (url.endsWith('browser-bootstrap')) return Response.json({ csrfNonce: current })
      const nonce = (init!.headers as Record<string, string>)['x-dsh-slop-csrf']!
      sent.push(nonce)
      return nonce === current ? Response.json({ path: '/' }) : Response.json({ error: 'invalid CSRF nonce', code: 'request' }, { status: 403 })
    }) as never)
    await call('home', { machineId: 'm' })
    current = 'b'.repeat(20)
    expect(await call('home', { machineId: 'm' })).toEqual({ path: '/' })
    expect(sent).toHaveLength(3)
  })
  it('tells an unreachable Host from a refusal', async () => {
    const failed = createCall((async () => { throw new TypeError('fetch failed') }) as never)
    await expect(failed('home', { machineId: 'm' }).catch(asFailure)).resolves.toMatchObject({ code: 'offline' })
  })
})

it('says the same things in English and Chinese', () => {
  const holes = (text: string): string[] => [...text.matchAll(/\{\w+\}/gu)].map(String).toSorted()
  expect(Object.keys(zh).toSorted()).toEqual(Object.keys(en).toSorted())
  for (const key of Object.keys(en) as (keyof typeof en)[]) expect(holes(zh[key]), key).toEqual(holes(en[key]))
})
