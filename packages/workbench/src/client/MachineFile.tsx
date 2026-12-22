import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import { Button, classifyFileType, FileTypeIcon, Modal } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { asFailure, type FailureCode, type WorkbenchCall, type WorkbenchError } from './api.ts'
import type { Documents, FileTabParams } from './documents.ts'
import type { Comparison, ComparisonLabels, EditorModule } from './editor/index.ts'
import { FileDocument } from './file-document.ts'
import { failureText } from './locales.ts'
import { ConnectionNotice, concernsConnection, Notice, type SignIn } from './Notice.tsx'
import { baseName, displayName, parentPath } from './paths.ts'
import { useStore } from './store.ts'
import { looksLikeStructure } from './trajectory/names.ts'
import type { ViewerTabParams } from './trajectory/open-trajectory.ts'
import css from './workbench.module.css'

export interface MachineFileFace {
  readonly documents: Documents
  readonly call: WorkbenchCall
  readonly loadEditor: () => Promise<EditorModule>
  readonly comparisonLabels: () => ComparisonLabels
  /** Absent while the viewer is off. */
  readonly openViewer?: (params: ViewerTabParams) => void
}

export type MachineFileProps = PropsRuntime<'sidebar.right.pane.tab'> & PropsLocale<'slopWorkbench'> & MachineFileFace

export function MachineFile(props: MachineFileProps): ReactNode {
  const { useTabInfo, useInput, inputActions, t } = props
  const { tab } = useTabInfo()
  const input = useInput(value => value)
  const params = tab.navigation.params as FileTabParams | undefined
  const signIn = { input, actions: inputActions }
  // DSH restores a tab after a reload without what it showed.
  if (params === undefined) return <Notice title={t('open.failed', { name: tab.title })} actions={<Button size="sm" variant="outline" onClick={() => { tab.actions.close() }}>{t('close')}</Button>} />
  return params.original === undefined
    ? <OpenFile {...props} id={tab.contentId} params={params} signIn={signIn} close={tab.actions.close} />
    : <Compared {...props} params={{ ...params, original: params.original }} signIn={signIn} />
}

/** Show an element that the editor chunk made. */
function Host({ element }: { readonly element: HTMLElement }): ReactNode {
  return <div className={css.editor} ref={useCallback((host: HTMLDivElement | null) => {
    if (host === null) return
    host.replaceChildren(element)
    // The row that opened this file is gone, and the focus with it. On a touch screen that would raise the keyboard.
    if (document.activeElement === document.body && matchMedia('(pointer: fine)').matches) element.querySelector<HTMLElement>('.cm-content')?.focus({ preventScroll: true })
  }, [element])} />
}

/** Asking again gives the same answer. */
const PERMANENT: ReadonlySet<FailureCode> = new Set(['unsupported', 'too-large', 'not-a-file'])

function Failed({ t, params, failure, signIn, onRetry }: Pick<MachineFileProps, 't'> & { readonly params: FileTabParams; readonly failure: WorkbenchError; readonly signIn: SignIn; readonly onRetry: () => void }): ReactNode {
  return concernsConnection(failure)
    ? <ConnectionNotice t={t} failure={failure} machine={{ id: params.machineId, name: params.machineName }} signIn={signIn} onRetry={onRetry} />
    : <Notice alert title={t('open.failed', { name: displayName(baseName(params.path)) })} actions={PERMANENT.has(failure.code) ? undefined : <Button size="sm" variant="outline" onClick={onRetry}>{t('retry')}</Button>}>{failureText(t, failure, params.machineName)}</Notice>
}

function OpenFile({ t, documents, call, loadEditor, comparisonLabels, openViewer, id, params, signIn, close }: MachineFileProps & { readonly id: string; readonly params: FileTabParams; readonly signIn: SignIn; readonly close: () => void }): ReactNode {
  const document = documents.ensure(id, () => new FileDocument(params, call, loadEditor, comparisonLabels))
  const state = useStore(document.state)
  const machine = params.machineName
  const name = displayName(baseName(params.path))
  const [comparison, setComparison] = useState<Comparison>()
  const { conflict } = state
  // “Saved” means something only after a change.
  const touched = useRef(false)
  touched.current ||= state.dirty
  useEffect(() => {
    if (conflict === undefined || conflict === null) return
    const view = document.compareConflict()
    setComparison(view)
    return () => { setComparison(undefined); view?.destroy() }
  }, [document, conflict])

  if (state.phase === 'loading') return <p className={css.quiet} role="status">{t('loading')}</p>
  if (state.phase === 'failed') return <Failed t={t} params={params} failure={state.failure!} signIn={signIn} onRetry={() => { void document.load() }} />

  const saveAndClose = async (): Promise<void> => { document.setClosing(false); if (await document.save()) close() }
  const status = state.saving ? t('saving') : state.dirty ? t('unsaved') : touched.current ? t('saved') : ''
  const folder = displayName(parentPath(params.path)).replace(/\/?$/u, '/')
  return (
    <div className={css.page} data-slop-file={state.dirty ? 'dirty' : 'clean'}>
      <div className={css.header}>
        <span className={css.location} title={displayName(params.path)}><span><bdi>{machine}:{folder}</bdi></span><b>{name}</b></span>
        {state.crlf && <span className={css.badge}>CRLF</span>}
        <span className={css.state} role="status">{status}</span>
        {openViewer !== undefined && looksLikeStructure(params.path) !== undefined && <Button size="sm" variant="ghost" onClick={() => { openViewer({ machineId: params.machineId, machineName: machine, path: params.path }) }}>{t('view')}</Button>}
        {conflict === undefined && <Button size="sm" variant={state.dirty ? 'primary' : 'outline'} disabled={!state.dirty || state.saving} onClick={() => { void document.save() }}>{t('save')}</Button>}
      </div>
      {state.saveFailure !== undefined && (concernsConnection(state.saveFailure)
        ? <ConnectionNotice key={state.saveFailure.code} t={t} failure={state.saveFailure} machine={{ id: params.machineId, name: machine }} signIn={signIn} note={t('save.kept')} onRetry={() => { void (conflict === undefined ? document.save() : document.overwrite(comparison?.text() ?? document.editor!.text())) }} />
        : <Notice alert title={failureText(t, state.saveFailure, machine)}>{t('save.kept')}</Notice>)}
      {conflict === null && <Notice alert title={t('conflict.gone', { machine })} actions={<>
        <Button size="sm" variant="primary" disabled={state.saving} onClick={() => { void document.overwrite(document.editor!.text()) }}>{t('conflict.create')}</Button>
        <Button size="sm" variant="outline" onClick={() => { document.dismissConflict() }}>{t('conflict.back')}</Button>
      </>} />}
      {conflict !== undefined && conflict !== null && <Notice alert title={t('conflict.title', { machine })} actions={<>
        <Button size="sm" variant="primary" disabled={state.saving} onClick={() => { if (comparison !== undefined) void document.overwrite(comparison.text()) }}>{t('conflict.mine')}</Button>
        <Button size="sm" variant="outline" disabled={state.saving} onClick={() => { document.takeTheirs() }}>{t('conflict.theirs')}</Button>
        <Button size="sm" variant="ghost" disabled={state.saving} onClick={() => { if (comparison !== undefined) document.editor!.replace(comparison.text()); document.dismissConflict() }}>{t('conflict.back')}</Button>
      </>}>{t('conflict.hint')}</Notice>}
      <Host element={comparison?.dom ?? document.editor!.dom} />
      <Modal open={state.closing} onClose={() => { document.setClosing(false) }} title={t('closing.title', { name })} closeLabel={t('close')} description={t('closing.hint')} footer={<>
        <Button variant="outline" onClick={() => { documents.close(id); close() }}>{t('closing.discard')}</Button>
        <Button variant="primary" autoFocus onClick={() => { void saveAndClose() }}>{t('save')}</Button>
      </>} />
    </div>
  )
}

function Compared({ t, call, loadEditor, comparisonLabels, params, signIn }: MachineFileProps & { readonly params: FileTabParams & { readonly original: string }; readonly signIn: SignIn }): ReactNode {
  const { machineId, original, path } = params
  const [attempt, setAttempt] = useState(0)
  const [shown, setShown] = useState<{ readonly view?: Comparison; readonly same?: boolean; readonly failure?: WorkbenchError }>({})
  const labels = useRef(comparisonLabels)
  useEffect(() => {
    const lifetime = new AbortController()
    let view: Comparison | undefined
    setShown({})
    Promise.all([loadEditor(), call('read', { machineId, path: original }, lifetime.signal), call('read', { machineId, path }, lifetime.signal)]).then(([module, left, right]) => {
      if (lifetime.signal.aborted) return
      view = module.createComparison({ original: left.text, text: right.text, path, editable: false, labels: labels.current() })
      setShown({ view, same: left.text === right.text && left.eol === right.eol })
    }, (error: unknown) => { if (!lifetime.signal.aborted) setShown({ failure: asFailure(error) }) })
    return () => { lifetime.abort(); view?.destroy() }
  }, [call, loadEditor, machineId, original, path, attempt])
  if (shown.failure !== undefined) return <Failed t={t} params={params} failure={shown.failure} signIn={signIn} onRetry={() => { setAttempt(attempt + 1) }} />
  if (shown.view === undefined) return <p className={css.quiet} role="status">{t('loading')}</p>
  // Names are enough, unless both files have the same one.
  const sameName = baseName(original) === baseName(path)
  const label = (file: string): string => displayName(sameName ? file : baseName(file))
  return (
    <div className={css.page} data-slop-comparison>
      <div className={css.strip}><span>{shown.same === true ? t('compare.same') : t('compare.hint', { left: label(original), right: label(path) })}</span></div>
      <Host element={shown.view.dom} />
    </div>
  )
}

/** The tab's name, with a dot while the text is not saved. */
export function MachineFileTitle({ useTabInfo, documents, t }: PropsRuntime<'sidebar.right.pane.tab.title'> & PropsLocale<'slopWorkbench'> & Pick<MachineFileFace, 'documents'>): ReactNode {
  const { tab } = useTabInfo()
  const dirty = useStore(documents.dirty).has(tab.contentId)
  return <><FileTypeIcon kind={classifyFileType(tab.title)} size={16} className={css.titleIcon} />{dirty && <span className={css.dirty} role="img" aria-label={t('unsaved')} />}{tab.title}</>
}
