import type { FileEntry, FileStat } from '@dsh-slop/workbench-contract'
import { asFailure, type WorkbenchCall, type WorkbenchError } from './api.ts'
import { joinPath, parentPath } from './paths.ts'
import { Store } from './store.ts'

export interface Level {
  readonly entries: readonly FileEntry[]
  /** The Machine has more entries. */
  readonly next?: string
  readonly loading: boolean
  readonly failure?: WorkbenchError
}

export interface FilesState {
  readonly machineId?: string
  /** The folder the tree starts from. Absent until the Machine told us its home. */
  readonly root?: string
  /** Why there is no root yet. */
  readonly failure?: WorkbenchError
  readonly levels: Readonly<Record<string, Level>>
  readonly expanded: readonly string[]
  readonly showHidden: boolean
}

/** What a new tab starts from. */
export interface FilesPreference {
  readonly machineId?: string
  readonly root?: string
  readonly showHidden?: boolean
}

const KEY = 'dsh-slop.workbench.files'
export const browserPreference = {
  read(): FilesPreference {
    try {
      const value = JSON.parse(localStorage.getItem(KEY) ?? '{}') as Record<string, unknown>
      return {
        ...(typeof value['machineId'] === 'string' ? { machineId: value['machineId'] } : {}),
        ...(typeof value['root'] === 'string' && value['root'].startsWith('/') ? { root: value['root'] } : {}),
        showHidden: value['showHidden'] === true,
      }
    } catch { return {} }
  },
  write(value: FilesPreference): void {
    try { localStorage.setItem(KEY, JSON.stringify(value)) } catch { /* Private browsing: the tab still works. */ }
  },
}

export function isDirectory(entry: FileEntry): boolean {
  return entry.kind === 'directory' || (entry.kind === 'symlink' && entry.target === 'directory')
}

export function isFile(entry: FileEntry): boolean {
  return entry.kind === 'file' || (entry.kind === 'symlink' && entry.target === 'file')
}

/** Lists folders of one Machine at a time. It outlives the tab's component, so hiding the tab loses nothing. */
export class FilesController {
  readonly state: Store<FilesState>
  private lifetime = new AbortController()

  constructor(private readonly call: WorkbenchCall, private readonly preference = browserPreference) {
    this.state = new Store<FilesState>({ levels: {}, expanded: [], showHidden: preference.read().showHidden === true })
  }

  /** Open the Machine used last, or the only choice. */
  restore(machineIds: readonly string[]): void {
    if (this.state.getSnapshot().machineId !== undefined) return
    const { machineId, root } = this.preference.read()
    if (machineId !== undefined && machineIds.includes(machineId)) this.select(machineId, root)
    else if (machineIds.length === 1) this.select(machineIds[0]!)
  }

  select(machineId: string, root?: string): void {
    this.lifetime.abort()
    this.lifetime = new AbortController()
    this.state.set({ machineId, levels: {}, expanded: [], showHidden: this.state.getSnapshot().showHidden })
    if (root === undefined) void this.home()
    else this.go(root)
  }

  /** Show a folder of any Machine. */
  show(machineId: string, root: string): void {
    if (this.state.getSnapshot().machineId === machineId) this.go(root)
    else this.select(machineId, root)
  }

  /** Start the tree from another folder. */
  go(root: string): void {
    const { failure: _failure, ...state } = this.state.getSnapshot()
    this.state.set({ ...state, root })
    void this.load(root)
  }

  async home(): Promise<void> {
    const { machineId } = this.state.getSnapshot()
    if (machineId === undefined) return
    const { signal } = this.lifetime
    try {
      const { path } = await this.call('home', { machineId }, signal)
      if (!signal.aborted) this.go(path)
    } catch (error) { if (!signal.aborted) this.state.patch({ failure: asFailure(error) }) }
  }

  toggle(path: string, expand: boolean): void {
    const { expanded, levels } = this.state.getSnapshot()
    this.state.patch({ expanded: expand ? [...expanded.filter(item => item !== path), path] : expanded.filter(item => item !== path) })
    if (expand && (levels[path] === undefined || levels[path].failure !== undefined)) void this.load(path)
  }

  setHidden(showHidden: boolean): void {
    this.state.patch({ showHidden })
    this.save()
  }

  /** List again whatever is on screen. Entries stay until their replacement arrives. */
  async refresh(): Promise<void> {
    const { root, expanded } = this.state.getSnapshot()
    if (root === undefined) { await this.home(); return }
    const shown = expanded.filter(path => path !== root && (root === '/' || path.startsWith(`${root}/`)))
    await Promise.all([root, ...shown].map(async path => { await this.load(path) }))
  }

  async more(path: string): Promise<void> {
    const level = this.state.getSnapshot().levels[path]
    if (level?.next !== undefined && !level.loading) await this.load(path, level)
  }

  /** What a connection problem stopped, tried again once the Machine is ready. */
  async resume(): Promise<void> {
    const { root, failure, levels } = this.state.getSnapshot()
    if (root === undefined ? failure !== undefined : Object.values(levels).some(level => level.failure !== undefined)) await this.refresh()
  }

  async createFolder(directory: string, name: string): Promise<void> {
    await this.call('mkdir', { machineId: this.machine(), path: joinPath(directory, name) })
    await this.changed(directory)
  }

  /** Create an empty file. Fails when the name is taken. */
  async createFile(directory: string, name: string): Promise<string> {
    const path = joinPath(directory, name)
    await this.call('save', { machineId: this.machine(), path, text: '', encoding: 'utf-8', eol: '\n', expected: null })
    await this.changed(directory)
    return path
  }

  async rename(path: string, name: string): Promise<void> {
    await this.call('rename', { machineId: this.machine(), path, destination: joinPath(parentPath(path), name) })
    this.forget(path)
    await this.changed(parentPath(path))
  }

  async stat(path: string): Promise<FileStat> {
    return await this.call('stat', { machineId: this.machine(), path })
  }

  /** Remove what `stat` described; it fails if that changed since. */
  async remove(stat: FileStat): Promise<void> {
    await this.call('remove', { machineId: this.machine(), path: stat.path, expected: stat.version })
    this.forget(stat.path)
    await this.changed(parentPath(stat.path))
  }

  private machine(): string {
    const { machineId } = this.state.getSnapshot()
    if (machineId === undefined) throw new Error('No Machine is selected.')
    return machineId
  }

  private forget(path: string): void {
    const { expanded, levels } = this.state.getSnapshot()
    const inside = (item: string): boolean => item === path || item.startsWith(`${path}/`)
    this.state.patch({ expanded: expanded.filter(item => !inside(item)), levels: Object.fromEntries(Object.entries(levels).filter(([item]) => !inside(item))) })
  }

  private async changed(directory: string): Promise<void> {
    if (this.state.getSnapshot().levels[directory] !== undefined) await this.load(directory)
  }

  private save(): void {
    const { machineId, root, showHidden } = this.state.getSnapshot()
    this.preference.write({ ...(machineId === undefined ? {} : { machineId }), ...(root === undefined ? {} : { root }), showHidden })
  }

  private async load(path: string, previous?: Level): Promise<void> {
    const machineId = this.machine()
    const { signal } = this.lifetime
    const { failure: _failure, ...known } = this.state.getSnapshot().levels[path] ?? { entries: [] }
    const started: Level = { ...known, loading: true }
    this.setLevel(path, started)
    let level: Level
    try {
      const page = await this.call('list', { machineId, path, ...(previous?.next === undefined ? {} : { cursor: previous.next }) }, signal)
      const names = new Set(page.entries.map(entry => entry.name))
      const entries = previous === undefined ? page.entries : [...previous.entries.filter(entry => !names.has(entry.name)), ...page.entries]
      level = { entries, loading: false, ...(page.nextCursor === undefined ? {} : { next: page.nextCursor }) }
    } catch (error) { level = { ...known, loading: false, failure: asFailure(error) } }
    // A newer listing of the same folder, or another Machine, has taken over.
    if (signal.aborted || this.state.getSnapshot().levels[path] !== started) return
    this.setLevel(path, level)
    // Only a folder that opened is worth coming back to.
    if (level.failure === undefined && path === this.state.getSnapshot().root) this.save()
  }

  private setLevel(path: string, level: Level): void {
    this.state.patch({ levels: { ...this.state.getSnapshot().levels, [path]: level } })
  }
}
