import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-api-terminal-controller/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import { FileTypeIcon, GuideArtworkFiles } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { createElement, Fragment } from 'react'
import { createCall } from './api.ts'
import { Documents, tabKey, tabTitle, type FileTabParams } from './documents.ts'
import type { EditorModule } from './editor/index.ts'
import { FilesController } from './files-controller.ts'
import { editorPhrasesZh, en, NAMESPACE, zh, type WorkbenchTranslate } from './locales.ts'
import { MachineFile, MachineFileTitle, type MachineFileFace } from './MachineFile.tsx'
import { MachineFiles, type MachineFilesFace } from './MachineFiles.tsx'
import { followMachines, type MachinesState, type SlopUi } from './machines.ts'
import { Store } from './store.ts'
import { openMachineTerminal } from './terminal.ts'
import css from './workbench.module.css'

declare module '@deepseek-ai/dsh-client-ui-sidebar-right/client' {
  interface SidebarRightTabParamsMap {
    'slop-machine-files': undefined
    'slop-machine-file': FileTabParams
  }
}

export const inject = ['slots', 'locale', 'sidebarRight', 'sidebarRightTabs', 'slopUi']

const FILES = 'slop-machine-files'
const FILE = 'slop-machine-file'

/** DSH loads this sibling script when it is first asked for. */
declare const require: { async(path: string): Promise<unknown> }
const loadEditor = async (): Promise<EditorModule> => await require.async('./client.editor.js') as EditorModule

export async function apply(ctx: Context): Promise<void> {
  const call = createCall()
  const features = await call('features', {})
  // With only the terminal on, DSH's own terminal menu offers the Machines.
  if (!features.files) return

  const slop = (ctx as unknown as { readonly slopUi: SlopUi }).slopUi
  ctx.effect(() => ctx.locale.register(NAMESPACE, 'en', en), 'slop-workbench: English')
  ctx.effect(() => ctx.locale.register(NAMESPACE, 'zh', zh), 'slop-workbench: Chinese')
  const t = ctx.locale.bind(NAMESPACE) as WorkbenchTranslate

  const machines = new Store<MachinesState>({ phase: 'loading', machines: [] })
  const documents = new Documents()
  const controllers = new Map<SessionId, FilesController>()
  const terminal = new Store<Context | undefined>(undefined)
  ctx.effect(() => () => { documents.dispose() }, 'slop-workbench: open files')
  if (features.terminal) ctx.inject(['webTerminals'], scoped => {
    terminal.set(scoped)
    scoped.effect(() => () => { terminal.set(undefined) }, 'slop-workbench: terminal')
  })

  ctx.effect(() => {
    const warn = (event: BeforeUnloadEvent): void => { if (documents.dirty.getSnapshot().size > 0) event.preventDefault() }
    window.addEventListener('beforeunload', warn)
    return () => { window.removeEventListener('beforeunload', warn) }
  }, 'slop-workbench: unsaved text')
  ctx.effect(() => ctx.sidebarRight.registerCloseHandler(FILE, (_sessionId, tab) => {
    const document = documents.get(tab.contentId)
    if (document?.state.getSnapshot().dirty === true) {
      ctx.sidebarRight.focus(tab.id)
      document.setClosing(true)
      // DSH keeps the tab when its close handler throws.
      throw new Error('This file has unsaved changes.')
    }
    documents.close(tab.contentId)
  }), 'slop-workbench: closing a file')

  ctx.effect(() => ctx.sidebarRightTabs.register({
    id: FILES, kind: FILES, title: () => t('files.title'),
    guide: [{ id: 'machine', order: 12, title: () => t('files.title'), description: () => t('files.description'), icon: GuideArtworkFiles }],
  }), 'slop-workbench: files tab')
  ctx.effect(() => ctx.sidebarRightTabs.register({ id: FILE, kind: FILE, title: tabTitle }), 'slop-workbench: file tab')

  const filesFace = (sessionId: SessionId): MachineFilesFace => {
    let files = controllers.get(sessionId)
    if (files === undefined) { files = new FilesController(call); controllers.set(sessionId, files) }
    const openTerminal: MachineFilesFace['openTerminal'] = new Store<ReturnType<MachineFilesFace['openTerminal']['getSnapshot']>>(undefined)
    const offer = (): void => {
      const scoped = terminal.getSnapshot()
      openTerminal.set(scoped === undefined ? undefined : async target => { await openMachineTerminal(scoped, call, sessionId, target, AbortSignal.timeout(30_000)) })
    }
    offer()
    ctx.effect(() => terminal.subscribe(offer), 'slop-workbench: terminal availability')
    return {
      files, machines, openTerminal,
      followMachines: () => followMachines(slop, machines),
      openFile: params => { ctx.sidebarRight.openContent(FILE, params, { key: tabKey(params) }) },
    }
  }
  const faces = new Map<SessionId, MachineFilesFace>()
  const fileFace: MachineFileFace = {
    documents, call, loadEditor,
    comparisonLabels: () => ({ keep: t('diff.keep'), revert: t('diff.revert'), phrases: ctx.locale.getLocale().active === 'zh' ? editorPhrasesZh : {} }),
  }
  ctx.effect(() => ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
    name: 'sidebar.right.pane.tab', key: FILES, locale: NAMESPACE,
    inject: (sessionId: SessionId) => {
      const face = faces.get(sessionId) ?? filesFace(sessionId)
      faces.set(sessionId, face)
      return face
    },
  }, MachineFiles)), 'slop-workbench: files')
  ctx.effect(() => ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({ name: 'sidebar.right.pane.tab', key: FILE, locale: NAMESPACE, inject: () => fileFace }, MachineFile)), 'slop-workbench: file')
  ctx.effect(() => ctx.slots.inject('sidebar.right.pane.tab.title', () => ctx.slots.register({ name: 'sidebar.right.pane.tab.title', key: FILES }, FilesTitle)), 'slop-workbench: files title')
  ctx.effect(() => ctx.slots.inject('sidebar.right.pane.tab.title', () => ctx.slots.register({ name: 'sidebar.right.pane.tab.title', key: FILE, locale: NAMESPACE, inject: () => ({ documents }) }, MachineFileTitle)), 'slop-workbench: file title')
}

function FilesTitle({ useTabInfo }: PropsRuntime<'sidebar.right.pane.tab.title'>) {
  return createElement(Fragment, null, createElement(FileTypeIcon, { kind: 'folder', size: 16, className: css.titleIcon }), useTabInfo().tab.title)
}
