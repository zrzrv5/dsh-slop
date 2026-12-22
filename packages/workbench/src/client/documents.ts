import type { FileDocument } from './file-document.ts'
import { baseName, displayName } from './paths.ts'
import { Store } from './store.ts'

/** What a file tab shows. `original` turns it into a read-only comparison. */
export interface FileTabParams {
  readonly machineId: string
  readonly machineName: string
  readonly path: string
  readonly original?: string
}

/** JSON keeps undecodable names, which `encodeURIComponent` rejects, as escapes. */
export function tabKey({ machineId, path, original }: FileTabParams): string {
  return JSON.stringify([machineId, path, ...(original === undefined ? [] : [original])])
}

/** A tab's title, from the address that DSH gives it. */
export function tabTitle(address: string): string {
  try {
    const key = JSON.parse(decodeURIComponent(address.slice(address.lastIndexOf('/') + 1))) as unknown
    if (!Array.isArray(key) || typeof key[1] !== 'string') return ''
    const name = displayName(baseName(key[1]))
    return typeof key[2] === 'string' ? `${displayName(baseName(key[2]))} ↔ ${name}` : name
  } catch { return '' }
}

/** Open files by DSH content id. They live until their tab closes. */
export class Documents {
  readonly dirty = new Store<ReadonlySet<string>>(new Set())
  private readonly open = new Map<string, { readonly document: FileDocument; readonly unsubscribe: () => void }>()

  get(id: string): FileDocument | undefined { return this.open.get(id)?.document }

  ensure(id: string, create: () => FileDocument): FileDocument {
    const existing = this.open.get(id)
    if (existing !== undefined) return existing.document
    const document = create()
    const unsubscribe = document.state.subscribe(() => { this.track(id, document.state.getSnapshot().dirty) })
    this.open.set(id, { document, unsubscribe })
    void document.load()
    return document
  }

  close(id: string): void {
    const entry = this.open.get(id)
    if (entry === undefined) return
    this.open.delete(id)
    entry.unsubscribe()
    entry.document.dispose()
    this.track(id, false)
  }

  dispose(): void { for (const id of this.open.keys()) this.close(id) }

  private track(id: string, dirty: boolean): void {
    const known = this.dirty.getSnapshot()
    if (known.has(id) === dirty) return
    const next = new Set(known)
    if (dirty) next.add(id); else next.delete(id)
    this.dirty.set(next)
  }
}
