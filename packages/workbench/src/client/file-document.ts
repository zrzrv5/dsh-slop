import type { TextFile } from '@dsh-slop/workbench-contract'
import { asFailure, type WorkbenchError, type WorkbenchCall } from './api.ts'
import type { Comparison, ComparisonLabels, Editor, EditorModule } from './editor/index.ts'
import { Store } from './store.ts'

export interface FileTarget {
  readonly machineId: string
  readonly machineName: string
  readonly path: string
}

export interface DocumentState {
  readonly phase: 'loading' | 'failed' | 'ready'
  /** Why it did not open. */
  readonly failure?: WorkbenchError
  readonly dirty: boolean
  readonly saving: boolean
  readonly saveFailure?: WorkbenchError
  /** The Machine has another version. `null` means that the file is gone. */
  readonly conflict?: TextFile | null
  /** The person asked to close the tab while there was unsaved text. */
  readonly closing: boolean
  readonly crlf: boolean
}

/** One open file. It owns the editor, so the text survives moving or hiding its tab. */
export class FileDocument {
  readonly state = new Store<DocumentState>({ phase: 'loading', dirty: false, saving: false, closing: false, crlf: false })
  editor: Editor | undefined
  private module: EditorModule | undefined
  private base: TextFile | undefined
  /** A save was cut off, so the Machine may hold either text. */
  private uncertain = false
  private readonly lifetime = new AbortController()

  constructor(readonly target: FileTarget, private readonly call: WorkbenchCall, private readonly loadEditor: () => Promise<EditorModule>, private readonly labels: () => ComparisonLabels) {}

  async load(): Promise<void> {
    this.state.patch({ phase: 'loading' })
    try {
      const [module, file] = await Promise.all([this.loadEditor(), this.read()])
      if (this.lifetime.signal.aborted) return
      this.module = module
      this.base = file
      this.editor?.destroy()
      this.editor = module.createEditor({ text: file.text, path: this.target.path, phrases: this.labels().phrases, onDirty: dirty => { this.state.patch({ dirty }) }, onSave: () => { void this.save() } })
      this.state.set({ phase: 'ready', dirty: false, saving: false, closing: false, crlf: file.eol === '\r\n' })
    } catch (error) {
      if (!this.lifetime.signal.aborted) this.state.patch({ phase: 'failed', failure: asFailure(error) })
    }
  }

  /** Save, unless the Machine has a version that this text did not start from. */
  async save(): Promise<boolean> {
    const { editor, base } = this
    const { phase, saving, conflict } = this.state.getSnapshot()
    if (editor === undefined || base === undefined || phase !== 'ready' || saving || conflict !== undefined) return false
    const text = editor.text()
    this.begin()
    try {
      if (this.uncertain) {
        const found = await this.readOrGone()
        this.uncertain = false
        if (found !== null && found.text === text && found.eol === base.eol && found.encoding === base.encoding) return this.saved(text, found.version)
        if (found?.version !== base.version) { this.state.patch({ saving: false, conflict: found }); return false }
      }
      return await this.write(text, base.version)
    } catch (error) { return await this.failed(error, text) }
  }

  /** Replace the Machine's version, which the person has just seen, with `text`. */
  async overwrite(text: string): Promise<boolean> {
    const { conflict } = this.state.getSnapshot()
    if (conflict === undefined || this.editor === undefined) return false
    this.editor.replace(text)
    this.begin()
    try {
      return await this.write(text, conflict?.version ?? null)
    } catch (error) { return await this.failed(error, text) }
  }

  /** Take the Machine's version. The replaced text stays in the editor's undo history. */
  takeTheirs(): void {
    const { conflict } = this.state.getSnapshot()
    if (conflict === undefined || conflict === null || this.editor === undefined) return
    this.base = conflict
    this.editor.replace(conflict.text)
    this.editor.markSaved(conflict.text)
    this.state.patch({ crlf: conflict.eol === '\r\n' })
    this.settle()
  }

  /** Back to the unsaved text; the next save compares again. */
  dismissConflict(): void { this.settle() }

  /** Show the Machine's version against the unsaved text, which stays editable. */
  compareConflict(): Comparison | undefined {
    const { conflict } = this.state.getSnapshot()
    if (conflict === undefined || conflict === null || this.editor === undefined || this.module === undefined) return undefined
    return this.module.createComparison({ original: conflict.text, text: this.editor.text(), path: this.target.path, editable: true, labels: this.labels() })
  }

  setClosing(closing: boolean): void { this.state.patch({ closing }) }

  dispose(): void {
    this.lifetime.abort()
    this.editor?.destroy()
    this.editor = undefined
  }

  private begin(): void {
    const { saveFailure: _failure, ...state } = this.state.getSnapshot()
    this.state.set({ ...state, saving: true })
  }

  private settle(): void {
    const { conflict: _conflict, saveFailure: _failure, ...state } = this.state.getSnapshot()
    this.state.set({ ...state, saving: false })
  }

  private async read(): Promise<TextFile> {
    return await this.call('read', { machineId: this.target.machineId, path: this.target.path }, this.lifetime.signal)
  }

  private async readOrGone(): Promise<TextFile | null> {
    try { return await this.read() } catch (error) {
      if (asFailure(error).code === 'not-found') return null
      throw error
    }
  }

  private async write(text: string, expected: TextFile['version'] | null): Promise<true> {
    const { encoding, eol } = this.base!
    const { machineId, path } = this.target
    const { version } = await this.call('save', { machineId, path, text, encoding, eol, expected })
    return this.saved(text, version)
  }

  private saved(text: string, version: TextFile['version']): true {
    this.base = { ...this.base!, text, version }
    this.settle()
    this.editor?.markSaved(text)
    return true
  }

  private async failed(error: unknown, text: string): Promise<boolean> {
    let failure = asFailure(error)
    if (failure.code === 'transport' || failure.code === 'offline' || failure.code === 'aborted') this.uncertain = true
    if (failure.code === 'stale-version' || failure.code === 'not-found' || failure.code === 'already-exists') {
      try {
        const found = await this.readOrGone()
        if (found?.text === text) { this.base = found; return this.saved(text, found.version) }
        this.state.patch({ saving: false, conflict: found })
        return false
      } catch (readError) { failure = asFailure(readError) }
    }
    this.state.patch({ saving: false, saveFailure: failure })
    return false
  }
}
